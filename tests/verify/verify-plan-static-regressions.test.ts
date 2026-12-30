import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { incrementalFixture } from "./incremental-fixture";
import { prepareFixture, type PrepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

function preview(f: PrepareFixture, decision: "run" | "reuse" | "blocked_preflight") {
  const before = { receipts: f.receipts(), steps: f.steps(), status: f.git(f.dir, "status", "--porcelain") };
  const json = f.verify("--plan", "--json");
  const code = decision === "blocked_preflight" ? 1 : 0;
  expect(json.code, json.err + json.out).toBe(code);
  const report = JSON.parse(json.out);
  expect(report).toMatchObject({
    ok: code === 0,
    inputs: { ok: code === 0 },
    forbidden_paths: { ok: true },
    stages: [{ id: "check", decision }],
  });
  const plain = f.verify("--plan");
  expect(plain.code, plain.err + plain.out).toBe(code);
  expect(plain.out).toContain("check: " + decision);
  expect({ receipts: f.receipts(), steps: f.steps(), status: f.git(f.dir, "status", "--porcelain") }).toEqual(
    before,
  );
  f.expectCleaned();
  return { report, text: plain.out };
}

function configureLauncher(f: PrepareFixture) {
  const prepare = f.probe("prepare", "", "env.FIXTURE_LAUNCHER");
  prepare.argv.unshift("fixture-static-launcher");
  f.configure(
    { prepare, check: f.probe("check", "", "null", "verify") },
    { environment: "isolated", prepare: ["prepare"] },
  );
}

function launcher(directory: string, identity: string) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "fixture-static-launcher"),
    "#!/bin/sh\nexport FIXTURE_LAUNCHER=" + identity + '\nexec "$@"\n',
    { mode: 0o755 },
  );
}

function assertRunAndReuse(f: PrepareFixture, head: string, identity: string) {
  const initial = preview(f, "run");
  expect(initial.report.stages[0].invalidation_reason).toBe("no_prior_pass");
  expect(initial.text).toContain("no_prior_pass");
  verifyPass(f.verify());
  const first = f.receipts()[0];
  expect(first).toMatchObject({ status: "pass", sha: head });
  const steps = f.steps();
  expect(steps.map(({ id, value, head }) => [id, value, head])).toEqual([
    ["prepare", identity, head],
    ["check", null, head],
  ]);
  const reused = preview(f, "reuse");
  expect(reused.report.stages[0]).toMatchObject({
    reused_from_sha: head,
    reused_from_seq: first.seq,
  });
  expect(reused.text).toContain("from seq " + first.seq + " " + head);
  expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
  expect(f.receipts()).toEqual([first]);
  expect(f.steps()).toEqual(steps);
  f.expectCleaned();
}

test("B-07/Q2-04 isolated preview searches beyond a missing parent-relative PATH entry", () => {
  const f = prepareFixture();
  try {
    const fallback = join(f.s.bin, "fixture-static-launcher");
    expect(existsSync(join(f.dir, "../node_modules/.bin/fixture-static-launcher"))).toBe(false);
    launcher(f.s.bin, "absolute-fallback");
    f.s.env.PATH = ["../node_modules/.bin", f.s.env.PATH].join(delimiter);
    configureLauncher(f);
    const { head } = f.open();
    assertRunAndReuse(f, head, "absolute-fallback");

    rmSync(fallback);
    const blocked = preview(f, "blocked_preflight");
    expect(blocked.report.inputs).toMatchObject({
      ok: false,
      reason: expect.stringContaining("fixture-static-launcher"),
    });
    expect(blocked.text).toContain("fixture-static-launcher");
    const steps = f.steps();
    verifyFail(f.verify(), /fixture-static-launcher/);
    expect(f.steps()).toEqual(steps);
    expect(f.receipts().filter(({ status }) => status === "pass")).toHaveLength(1);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("Q2-05 isolated preview observes a tracked executable omitted by sparse checkout", () => {
  const f = prepareFixture({ "present/marker.txt": "keep this directory" });
  try {
    launcher(join(f.dir, "tools/bin"), "fixed-tree");
    const program = "tools/bin/fixture-static-launcher";
    const head = f.commit(f.dir, "track isolated program", program);
    expect(f.git(f.dir, "ls-tree", head, program)).toMatch(/^100755 blob /);
    f.git(f.dir, "sparse-checkout", "set", "--cone", "present");
    expect(existsSync(join(f.dir, program))).toBe(false);
    expect(f.git(f.dir, "status", "--porcelain")).toBe("");
    f.s.env.PATH = ["tools/bin", f.s.env.PATH].join(delimiter);
    configureLauncher(f);
    f.open();
    assertRunAndReuse(f, head, "fixed-tree");
    expect(existsSync(join(f.dir, program))).toBe(false);
    expect(f.git(f.dir, "status", "--porcelain")).toBe("");
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("Q1-03 same-batch startup failure invalidates a successful stage as prior_failed", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "stageA", globs: ["a/**"] },
      { id: "stageB", globs: ["b/**"] },
    ]);
    const first = f.run(r, ["stageA", "stageB"]).receipt;
    f.makeCandidate(r, "a/one.txt", "A changed");
    const runner = join(f.s.root, "broken-stage");
    writeFileSync(runner, `#!${join(f.s.root, "missing-interpreter")}\nexit 0\n`, { mode: 0o755 });
    let previous: string[] = [];
    f.edit(({ extensions }) => {
      previous = extensions.actions.stageB.argv;
      extensions.actions.stageB.argv = [runner];
    });
    const offset = f.events().length;
    expect(f.verify(r, "--mode", "all").code).toBe(1);
    const failure = f.evidence().at(-1)!;
    expect(failure.seq).toBeGreaterThan(first.seq);
    expect(failure).toMatchObject({
      status: "fail",
      sha: r.head,
      meta: {
        startup_failure: true,
        failed_phase: "stage stageB",
        stages: [{ stage: "stageA", exit_code: 0 }],
      },
    });
    expect(failure.meta.stages[0].reused).not.toBe(true);
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toEqual(["stageA"]);
    const evidence = f.evidence();
    const events = f.events();
    const json = f.verify(r, "--mode", "all", "--plan", "--json");
    expect(json.code, json.err + json.out).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({
      ok: true,
      stages: [
        { id: "stageA", decision: "run", invalidation_reason: "prior_failed" },
        { id: "stageB", decision: "run", invalidation_reason: "prior_failed" },
      ],
    });
    const text = f.verify(r, "--mode", "all", "--plan");
    expect(text.code, text.err + text.out).toBe(0);
    expect(text.out).toMatch(/^stageA: run .*prior_failed/m);
    expect(text.out).toMatch(/^stageB: run .*prior_failed/m);
    expect(f.evidence()).toEqual(evidence);
    expect(f.events()).toEqual(events);

    f.edit(({ extensions }) => {
      extensions.actions.stageB.argv = previous;
    });
    const next = f.run(r, ["stageA", "stageB"]).receipt;
    expect(next.meta.stages.every(({ reused }) => !reused)).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
