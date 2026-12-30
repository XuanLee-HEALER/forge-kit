import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { incrementalFixture } from "./incremental-fixture";
import { prepareFixture, type PrepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

function preview(f: PrepareFixture, decision: "run" | "reuse" | "blocked_preflight", reason?: RegExp) {
  const before = { receipts: f.receipts(), steps: f.steps(), status: f.git(f.dir, "status", "--porcelain") };
  const json = f.verify("--plan", "--json");
  const code = decision === "blocked_preflight" ? 1 : 0;
  expect(json.code, json.err + json.out).toBe(code);
  const report = JSON.parse(json.out);
  expect(report).toMatchObject({ ok: code === 0, stages: [{ id: "check", decision }] });
  if (reason) expect(report.stages[0].reason).toMatch(reason);
  const plain = f.verify("--plan");
  expect(plain.code, plain.err + plain.out).toBe(code);
  expect(plain.out).toContain(decision);
  if (reason) expect(plain.out).toMatch(reason);
  expect({ receipts: f.receipts(), steps: f.steps(), status: f.git(f.dir, "status", "--porcelain") }).toEqual(
    before,
  );
  f.expectCleaned();
  return report;
}

test.each([true, false])(
  "B-02 previews relative PATH with tracked program executable=%s",
  (executable) => {
    const f = prepareFixture();
    try {
      f.file(f.dir, "tools/bin/fixture-tool", '#!/bin/sh\nexec "$@"\n');
      chmodSync(join(f.dir, "tools/bin/fixture-tool"), executable ? 0o755 : 0o644);
      const head = f.commit(f.dir, "track program", "tools/bin/fixture-tool");
      expect(f.git(f.dir, "ls-tree", head, "tools/bin/fixture-tool")).toMatch(
        executable ? /^100755 blob / : /^100644 blob /,
      );
      f.s.env.PATH = ["tools/bin", f.s.env.PATH].join(delimiter);
      const prepare = f.probe("prepare");
      prepare.argv.unshift("fixture-tool");
      f.configure(
        { prepare, check: f.probe("check", "", "null", "verify") },
        {
          environment: "isolated",
          prepare: ["prepare"],
        },
      );
      f.open();
      if (executable) {
        expect(preview(f, "run").stages[0].invalidation_reason).toBe("no_prior_pass");
        verifyPass(f.verify());
        const source = f.receipts()[0];
        expect(preview(f, "reuse").stages[0]).toMatchObject({
          reused_from_sha: head,
          reused_from_seq: source.seq,
        });
        expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
        expect(f.steps().map(({ id }) => id)).toEqual(["prepare", "check"]);
      } else {
        expect(preview(f, "blocked_preflight", /fixture-tool/).inputs.ok).toBe(false);
        verifyFail(f.verify(), /fixture-tool/);
        expect(f.steps()).toEqual([]);
        expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
      }
    } finally {
      f.s.cleanup();
    }
  },
  20_000,
);

test("Q2-01 worktree preview honors custom global exclusions and still checks forbidden paths", () => {
  const f = prepareFixture();
  try {
    const ignored = "local-only-fixture";
    const excludes = join(f.s.home, "custom-excludes");
    writeFileSync(excludes, ignored + "\n");
    f.git(f.dir, "config", "--global", "core.excludesFile", excludes);
    f.file(f.dir, ignored, "local-only bytes");
    expect(f.git(f.dir, "status", "--porcelain")).toBe("");
    const check = f.probe("check", "", "null", "verify");
    f.configure({ check }, { environment: "worktree" });
    f.open();
    expect(preview(f, "run").inputs.ok).toBe(true);
    verifyPass(f.verify());
    preview(f, "reuse");
    f.configure(
      { check },
      Object.assign({ environment: "worktree" as const }, { forbidden_paths: [ignored] }),
    );
    const blocked = preview(f, "blocked_preflight", /local-only-fixture/);
    expect(blocked.inputs.ok).toBe(true);
    expect(blocked.forbidden_paths.ok).toBe(false);
    verifyFail(f.verify(), /local-only-fixture/);
    expect(f.steps()).toHaveLength(1);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("B-03/Q2-02 isolated preview checks gitlink materialization and accepts fixed submodule cwd", () => {
  const f = prepareFixture();
  try {
    const library = join(f.s.root, "library");
    const nested = join(f.s.root, "nested-library");
    for (const repo of [library, nested]) {
      mkdirSync(repo);
      f.initGit(repo);
    }
    f.file(nested, "inside/marker.txt", "nested fixed content");
    f.commit(nested, "nested library", "inside/marker.txt");
    f.git(library, "-c", "protocol.file.allow=always", "submodule", "add", nested, "nested");
    f.commit(library, "pin nested library", ".gitmodules", "nested");
    f.git(f.dir, "-c", "protocol.file.allow=always", "submodule", "add", library, "library");
    f.git(f.dir, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
    f.commit(f.dir, "pin library", ".gitmodules", "library");
    const check = f.probe("check", "", "null", "verify");
    f.configure({ check }, { environment: "isolated" });
    f.open();
    preview(f, "run");
    verifyPass(f.verify());
    preview(f, "reuse");
    f.git(f.dir, "-C", "library", "submodule", "deinit", "--force", "--", "nested");
    expect(preview(f, "blocked_preflight", /gitlink|submodule/i).inputs.ok).toBe(false);
    verifyFail(f.verify(), /gitlink|submodule/i);
    expect(f.steps()).toHaveLength(1);
    f.git(f.dir, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
    for (const cwd of ["service/library", "service/library/nested/inside"]) {
      check.cwd = cwd;
      f.configure({ check }, { environment: "isolated" });
      preview(f, "run");
      verifyPass(f.verify());
      preview(f, "reuse");
      expect(verifyPass(f.verify()).reused).toBe(true);
    }
    expect(f.steps()).toHaveLength(3);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("B-04/Q2-03 root worktree preview uses the same instance input key as isolated execution", () => {
  const f = incrementalFixture(["."]);
  try {
    const dir = f.s.work;
    f.git(dir, "init", "-b", "main");
    f.git(dir, "config", "user.name", "Fixture");
    f.git(dir, "config", "user.email", "fixture@example.invalid");
    f.write(dir, ".gitignore", ".workbench/\n");
    f.write(dir, "tracked.txt", "baseline");
    const base = f.commit(dir, "baseline", [".gitignore", "tracked.txt"]);
    const branch = "feature-root";
    f.git(dir, "switch", "-c", branch);
    f.write(dir, "tracked.txt", "candidate");
    const head = f.commit(dir, "candidate", ["tracked.txt"]);
    const r = { name: ".", dir, branch, base, head, source: dir };
    f.s.privateFile(".workbench/actions/input.txt", "instance material");
    f.configure([{ id: "check", inputs: ["input.txt"] }], { environment: "isolated" });
    f.edit(({ extensions }) => {
      Object.assign(extensions.actions.check, { cwd: ".workbench/actions" });
    });
    f.open([r]);
    const source = f.run(r, ["check"]).receipt;
    const receipts = f.evidence();
    const steps = f.events();
    const json = f.checkPass(f.verify(r, "--mode", "all", "--plan", "--json"));
    expect(json).toMatchObject({
      ok: true,
      stages: [{ id: "check", decision: "reuse", reused_from_seq: source.seq, reused_from_sha: head }],
    });
    const plain = f.verify(r, "--mode", "all", "--plan");
    expect(plain.code, plain.err + plain.out).toBe(0);
    expect(plain.out).toContain("reuse");
    expect(f.evidence()).toEqual(receipts);
    expect(f.events()).toEqual(steps);
    expect(f.run(r, []).output.reused).toBe(true);
    expect(f.git(dir, "status", "--porcelain")).toBe("");
  } finally {
    f.s.cleanup();
  }
}, 20_000);
