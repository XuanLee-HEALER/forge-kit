import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { executionSnapshot } from "../../src/ledger/delivery-checks/execution";
import { VerificationRun } from "../../src/verify/execution/verification-run";
import { prepareVerificationCheckout } from "../../src/verify/isolation/verification-checkout";
import { verificationFileVersion } from "../../src/verification-runtime/execution/verification-launch";
import { withPhaseFixture } from "../helpers/phase-checkpoint";
import { success } from "../helpers/lifecycle-fixture";
import { changeSelectionFixture, selectionTask } from "./change-selection-fixture";
import { assertIsolated, expectFetches, gitProbe, gitTrace } from "./isolated-base-fixture";

test("G01 isolated stages can read only the two selected shallow snapshots", () => {
  const f = changeSelectionFixture();
  try {
    let middle = "";
    const r = f.repo("app", { "old.txt": "original\n" }, (dir) => {
      f.write(dir, "old.txt", "middle\n");
      middle = f.commit(dir, "middle", ["old.txt"]);
      f.git(dir, "rm", "old.txt");
      f.write(dir, "new.txt", "candidate\n");
      return f.commit(dir, "candidate", ["new.txt"]);
    });
    f.write(r.source, "unrelated.txt", "unrelated");
    const unrelated = f.commit(r.source, "unrelated", ["unrelated.txt"]);
    f.git(r.source, "tag", "fixture-tag", unrelated);
    const sourceState = () => [
      f.git(r.dir, "rev-parse", "HEAD"),
      f.git(r.dir, "symbolic-ref", "HEAD"),
      f.git(r.dir, "show-ref"),
      f.git(r.dir, "status", "--porcelain"),
      f.git(r.source, "status", "--porcelain"),
    ];
    const before = sourceState();
    const trace = gitTrace(f.s);
    const probe = gitProbe(f.s, "old.txt", [middle, unrelated]);
    f.configure([{ id: "check", argv: probe.argv }]);
    f.open([r]);
    f.checkPass(f.verify(r, "--isolated", "--mode", "all"));
    expect(probe.rows()).toHaveLength(1);
    assertIsolated(probe.rows()[0], r, f.s.git(r.dir, "diff", "--name-only", r.base, r.head), "original\n");
    expectFetches(trace.fetches(), r.dir, r.head, r.base);
    expect(sourceState()).toEqual(before);
    expect(f.evidence().at(-1)).toMatchObject({
      status: "pass",
      meta: { base_sha: r.base, stages: [{ stage: "check", exit_code: 0 }] },
    });
  } finally {
    f.s.cleanup();
  }
}, 30000);

test("G02 signed phase and full run select the correct baseline", () => {
  withPhaseFixture((f) => {
    const r = f.primary;
    const probe = gitProbe(f.s, "initial.txt");
    const config = parse(f.s.read(".workbench/workbench.yaml"));
    config.extensions.actions.build.argv = probe.argv;
    config.extensions.verification.stages = ["build"];
    delete config.extensions.stages.test;
    delete config.extensions.stages.docs;
    f.s.privateFile(".workbench/workbench.yaml", stringify(config));
    const t = f.open();
    t.start("p1");
    const p1 = r.commit("initial.txt", "phase one\n");
    t.review();
    success(t.verify(r, "--stage", "build"));
    t.checkpoint();
    t.start("p2");
    const head = r.commit("second.txt", "phase two\n");
    const trace = gitTrace(f.s);
    const start = probe.rows().length;
    const startFetch = trace.fetches().length;
    const environments = [[], ["--isolated"]];
    for (const environment of environments) success(t.verify(r, "--stage", "build", ...environment));
    for (const environment of environments) success(t.verify(r, ...environment));
    const rows = probe.rows().slice(start);
    expect(rows).toHaveLength(4);
    const phase = rows.slice(0, 2);
    const full = rows.slice(2);
    for (const [pair, base, manifest, blob] of [
      [phase, p1, "second.txt\n", "phase one\n"],
      [full, r.base, "initial.txt\nsecond.txt\n", "service"],
    ] as const) {
      const isolated = pair[1];
      const worktree = pair[0];
      assertIsolated(isolated, { base, head }, manifest, blob);
      for (const key of ["base", "head", "manifest", "blob", "diff", "resolved"] as const)
        expect(worktree[key]).toEqual(isolated[key]);
    }
    expectFetches(trace.fetches().slice(startFetch), r.dir, head, p1, head, r.base);
    const receipts = t
      .receipts()
      .filter((e) => e.receipt.kind === "verify")
      .slice(-4);
    expect(receipts.map((e) => [e.sha, e.receipt.meta.base_sha, e.receipt.meta.verification_scope])).toEqual([
      [head, p1, "phase"],
      [head, p1, "phase"],
      [head, r.base, "full"],
      [head, r.base, "full"],
    ]);
  });
}, 120000);

test("G03 equal baseline fetches candidate once; custom command has no baseline", () => {
  const f = changeSelectionFixture();
  try {
    const r = f.repo("app", { "old.txt": "original\n" });
    const trace = gitTrace(f.s);
    const probe = gitProbe(f.s);
    f.configure([{ id: "check", argv: probe.argv }]);
    f.open([r]);
    f.checkPass(f.verify(r, "--isolated", "--mode", "all"));
    assertIsolated(probe.rows()[0], r, "", "original\n");
    f.write(r.dir, "old.txt", "new candidate\n");
    const head = f.commit(r.dir, "standalone candidate", ["old.txt"]);
    const standalone = gitProbe(f.s, "old.txt", [r.base]);
    f.checkPass(f.verify({ ...r, head }, "--isolated", "--kind", "test", "--", ...standalone.argv));
    assertIsolated(standalone.rows()[1], { head });
    expectFetches(trace.fetches(), r.dir, r.head, head);
  } finally {
    f.s.cleanup();
  }
}, 30000);

test("G04 base fetch failure prevents preparation and stages, retry succeeds", () => {
  const f = changeSelectionFixture();
  try {
    const r = f.changedRepo();
    const trace = gitTrace(f.s);
    const probe = gitProbe(f.s, "tracked.txt");
    f.configure([{ id: "check", argv: probe.argv }], { prepare: ["prepare"] });
    f.open([r]);
    writeFileSync(trace.fault, r.base);
    const result = f.verify(r, "--isolated", "--mode", "all");
    expect(result.code).not.toBe(0);
    expect(result.err + result.out).toContain("checkout preparation");
    expect(result.err + result.out).toContain("fixture baseline fetch refused");
    expect(f.evidence().at(-1)).toMatchObject({
      status: "fail",
      meta: { failed_phase: "checkout preparation" },
    });
    const failure = f.evidence().at(-1)!;
    expect(failure.meta.log_path).toBeString();
    const log = readFileSync(String(failure.meta.log_path), "utf8");
    expect(log).toContain("checkout preparation");
    expect(log).toContain("fixture baseline fetch refused");
    expect(f.evidence().filter((e) => e.status === "pass")).toEqual([]);
    expect(probe.rows()).toEqual([]);
    expect(f.events()).toEqual([]);
    expectFetches(trace.fetches(), r.dir, r.head, r.base);
    rmSync(trace.fault);
    f.checkPass(f.verify(r, "--isolated", "--mode", "all"));
    assertIsolated(probe.rows()[0], r, "src/one.ts\nsrc/two.ts\n", "baseline\n");
    expect(f.events().map((e) => e.id)).toEqual(["prepare"]);
    expectFetches(trace.fetches(), r.dir, r.head, r.base, r.head, r.base);
  } finally {
    f.s.cleanup();
  }
}, 30000);

test("G04 missing source baseline fails in checkout preparation before actions", () => {
  const f = changeSelectionFixture();
  try {
    const r = f.changedRepo();
    f.configure([{ id: "check" }], { prepare: ["prepare"] });
    f.open([r]);
    const git = f.git(r.dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const object = join(git, "objects", r.base.slice(0, 2), r.base.slice(2));
    renameSync(object, object + ".held");
    try {
      const result = f.verify(r, "--isolated", "--mode", "all");
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toMatch(/base|baseline/i);
      expect(result.err + result.out).toContain("checkout preparation");
      expect(result.err + result.out).toContain("Cannot read Git base commit");
      expect(f.evidence().at(-1)).toMatchObject({
        status: "fail",
        meta: { failed_phase: "checkout preparation" },
      });
      const failure = f.evidence().at(-1)!;
      expect(failure.meta.log_path).toBeString();
      const log = readFileSync(String(failure.meta.log_path), "utf8");
      expect(log).toContain("checkout preparation");
      expect(log).toContain("Cannot read Git base commit");
      expect(f.events()).toEqual([]);
      expect(f.evidence().filter((e) => e.status === "pass")).toEqual([]);
    } finally {
      renameSync(object + ".held", object);
    }
    f.checkPass(f.verify(r, "--isolated", "--mode", "all"));
  } finally {
    f.s.cleanup();
  }
}, 30000);

for (const mutation of ["tracked", "HEAD"]) {
  test("G05 isolated stage mutation is rejected: " + mutation, () => {
    const f = changeSelectionFixture();
    try {
      const r = f.changedRepo();
      const probe = gitProbe(
        f.s,
        "tracked.txt",
        [],
        mutation === "tracked"
          ? 'await Bun.write("tracked.txt","mutated");'
          : 'process.exit(Bun.spawnSync(["git","checkout","--detach",base]).exitCode);',
      );
      f.configure([{ id: "check", argv: probe.argv }]);
      f.open([r]);
      const result = f.verify(r, "--isolated", "--mode", "all");
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toMatch(/checkout revision or tracked inputs/);
      expect(f.evidence().at(-1)?.status).toBe("fail");
      expect(existsSync(probe.rows()[0].checkout)).toBe(false);
      expect(f.git(r.dir, "status", "--porcelain")).toBe("");
      expect(f.git(r.dir, "rev-parse", "HEAD")).toBe(r.head);
    } finally {
      f.s.cleanup();
    }
  }, 30000);
}

test("G04 malformed or non-commit declared stage input is rejected by checkout preparation", () => {
  const f = changeSelectionFixture();
  try {
    const r = f.changedRepo();
    f.configure([{ id: "check" }]);
    f.open([r]);
    const ledger = new Ledger(f.s.work);
    try {
      const snap = executionSnapshot(ledger, { task: selectionTask, cwd: r.dir });
      const manifest = f.s.privateFile("fixture-manifest", "src/one.ts\nsrc/two.ts\n");
      const witness = verificationFileVersion(manifest);
      for (const baseSha of ["invalid-commit-id", f.git(r.dir, "rev-parse", r.base + ":tracked.txt")]) {
        const run = new VerificationRun(f.s.work, ledger, snap, Date.now(), undefined, []);
        run.environment = "isolated";
        run.stageInputs = {
          baseSha,
          changedFilesFile: manifest,
          changedFilesSha256: witness.sha256,
          witness,
        };
        try {
          expect(() =>
            prepareVerificationCheckout(run, { PATH: f.s.env.PATH }, "isolated", 10000, undefined, []),
          ).toThrow(/base.*commit|fetch.*base/i);
          expect(run.phase).toBe("checkout preparation");
          expect(run.results).toEqual([]);
        } finally {
          run.dispose();
        }
        expect(existsSync(run.temporary!)).toBe(false);
      }
    } finally {
      ledger.closeDb();
    }
    expect(f.events()).toEqual([]);
    expect(f.evidence()).toEqual([]);
    f.checkPass(f.verify(r, "--isolated", "--mode", "all"));
  } finally {
    f.s.cleanup();
  }
}, 30000);
