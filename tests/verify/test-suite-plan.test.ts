import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseTestArguments, planTestJobs, type TestPlan } from "../../scripts/test-suite-plan";
import { runTestPhases } from "../../scripts/test-suite-scheduling";
import { kit, sandbox } from "../helpers/sandbox";
import { summary, withSuite } from "./test-suite-fixture";

const delivery = "tests/ship/delivery.test.ts";
const auditRefresh = "tests/ui/large-audit-refresh.test.ts";
const ordinary = ["tests/aaa/first.test.ts", "tests/aaa/second.test.ts"];
const measuredLongest = [
  "tests/verify/failure-fingerprint-waiver.test.ts",
  "tests/verify/configuration-and-evidence.test.ts",
  "tests/ledger/review-coverage.test.ts",
  "tests/verify/baseline-waiver.test.ts",
  delivery,
  "tests/ledger/handoff-release.test.ts",
];
const serialUi = [
  "browser-changes-cost",
  "browser-family",
  "browser-jump-changes",
  "browser-jump-isolation",
  "browser-jump-recovery",
  "browser-keyboard-shortcuts",
  "browser-keyboard",
  "browser-polish",
  "browser-snapshots",
  "browser-task-tree",
  "browser-visual",
  "browser-workflows",
  "browser",
  "changes-history-rework",
  "changes-recovery",
  "changes",
  "closed-gate-browser",
  "history-http",
  "large-audit-refresh",
  "markdown-links",
  "observatory-boundaries",
  "observatory-limits",
  "phase-checkpoint-browser",
  "relationships-http",
  "session-http",
  "session-sse",
  "sse-updates",
].map((name) => `tests/ui/${name}.test.ts`);
const serial = [
  "tests/guard/default-branch.test.ts",
  "tests/rex/approval-binding.test.ts",
  "tests/rex/ask.test.ts",
  "tests/rex/capability-probe.test.ts",
  "tests/rex/followup-probe.test.ts",
  "tests/rex/installation.test.ts",
  "tests/ship/runbook-waves.test.ts",
  ...serialUi,
];

function discover() {
  return [
    ...new Bun.Glob("tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}").scanSync(kit),
  ];
}

test("the planner imports without running discovery, preparing fixtures or starting a process", () => {
  const s = sandbox();
  try {
    const entry = s.privateFile(
      "import.ts",
      `import { strict as assert } from "node:assert";
import { readdirSync } from "node:fs";
const before = readdirSync(process.env.TMPDIR);
Bun.spawn = Bun.spawnSync = () => assert.fail("planner started a process");
Bun.Glob = function () { assert.fail("planner began filesystem discovery"); };
const { planTestJobs } = await import(${JSON.stringify(resolve(kit, "scripts/test-suite-plan.ts"))});
assert.deepEqual(planTestJobs(["tests/probe.test.ts"], [], 1), {
  parallel: [{ file: "tests/probe.test.ts", shard: 0, shards: 1 }],
  serial: [],
});
assert.deepEqual(readdirSync(process.env.TMPDIR), before);
`,
    );
    const before = readdirSync(s.root);
    const child = Bun.spawnSync([process.execPath, entry], {
      cwd: s.work,
      env: { ...s.env, FORGE_FIXTURE_BUN_CACHE: "/missing-cache" },
      timeout: 5_000,
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString()).toBe("");
    expect(child.stderr.toString()).toBe("");
    expect(readdirSync(s.root)).toEqual(before);
  } finally {
    s.cleanup();
  }
});

test("the unfiltered plan dispatches every discovered file in exactly one phase", () => {
  const discovered = discover();
  const workers = 3;
  const plan = planTestJobs(discovered, [], workers);
  const ordinaryFiles = discovered.filter((file) => !serial.includes(file));
  expect(plan.serial).toEqual(serial.map((file) => ({ file, shard: 0, shards: 1 })));
  expect(
    plan.parallel
      .filter(({ file }) => file !== delivery)
      .map(({ file }) => file)
      .sort(),
  ).toEqual(ordinaryFiles.filter((file) => file !== delivery).sort());
  expect(plan.parallel.map(({ file }) => file)).toContain("tests/ui/browser-keyboard-visual.test.ts");
  expect(plan.parallel.map(({ file }) => file)).toContain("tests/ui/observatory-regressions.test.ts");
  expect(plan.parallel.filter(({ file }) => file === delivery)).toEqual(
    Array.from({ length: workers }, (_, shard) => ({ file: delivery, shard, shards: workers })),
  );
  expect(
    plan.parallel
      .filter(({ file }) => file !== delivery)
      .every(({ shard, shards }) => shard === 0 && shards === 1),
  ).toBe(true);
});

test("the planner preserves longest priorities ahead of extra delivery shards and ordinary work", async () => {
  const discovered = discover();
  for (const file of measuredLongest) expect(discovered).toContain(file);
  const files = [...ordinary.toReversed(), ...measuredLongest.toReversed()];
  const expected = [
    ...measuredLongest.map((file) => [file, 0]),
    [delivery, 1],
    [delivery, 2],
    ...ordinary.map((file) => [file, 0]),
  ];
  const plan = planTestJobs(files.toReversed(), files, 3);
  expect(plan.serial).toEqual([]);
  expect(plan.parallel.map(({ file, shard }) => [file, shard])).toEqual(expected);
  const dispatched: unknown[] = [];
  await runTestPhases(
    plan,
    3,
    async ({ file, shard }) => {
      dispatched.push([file, shard]);
    },
    () => false,
  );
  expect(dispatched).toEqual(expected);

  await withSuite(async (suite) => {
    for (const file of [...files, "tests/aaa/unselected.test.ts"]) suite.add(file);
    const { code, output } = await suite.run(files, "1").result();
    expect(code, output).toBe(0);
    expect(suite.starts().map(({ file }) => file)).toEqual([...measuredLongest, ...ordinary]);
    expect(summary(output)).toMatchObject({ pass: files.length, fail: 0, workers: 1 });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);

test("planner selects ordinary, serial and mixed subsets with set semantics", () => {
  const [a, b] = ordinary;
  const [c, d] = serialUi;
  const files = [d, b, c, a];
  const inspect = (selected: string[]) => {
    const plan = planTestJobs(files, selected, 1);
    return [plan.parallel.map(({ file }) => file), plan.serial.map(({ file }) => file)];
  };
  expect(inspect([b, b])).toEqual([[b], []]);
  expect(inspect([d, c, d])).toEqual([[], [c, d]]);
  expect(inspect([d, b, c, a, b])).toEqual([
    [a, b],
    [c, d],
  ]);
  expect(() => inspect([a, "tests/missing.test.ts"])).toThrow("Unknown test file");
  expect(() => planTestJobs([], [], 1)).toThrow("Unknown test file");
});

const invalidShards = [
  ["--shard"],
  ["--shard", "1/4", "--shard", "2/4"],
  ["--shard=1/4", "--shard=1/4"],
  ...[
    "1.0/4",
    "1/2e1",
    "0x1/4",
    "+1/4",
    "0/4",
    "1/0",
    "5/4",
    "1/9007199254740993",
    "9007199254740993/9007199254740993",
    "1",
    "1/4/5",
  ].map((value) => ["--shard", value]),
];

test("shared shard argument contract rejects invalid values and preserves selection", () => {
  for (const args of invalidShards) expect(() => parseTestArguments(args)).toThrow(/shard/i);
  expect(parseTestArguments(ordinary)).toMatchObject({ files: ordinary });
  expect(parseTestArguments(["--shard", "1/1", ...ordinary])).toEqual({
    files: ordinary,
    shard: { index: 1, total: 1 },
  });
  expect(parseTestArguments([ordinary[0], "--shard=4/4", ordinary[1]])).toEqual({
    files: ordinary,
    shard: { index: 4, total: 4 },
  });
});

function units(plan: TestPlan) {
  return (["parallel", "serial"] as const)
    .flatMap((phase) => plan[phase].map((job) => JSON.stringify({ phase, ...job })))
    .sort();
}

test("four independent plans cover the same phase-tagged internal jobs with balanced counts", () => {
  const discovered = discover();
  for (const selected of [
    [],
    [
      ...measuredLongest,
      ...discovered.filter((file) => !measuredLongest.includes(file) && !serial.includes(file)).slice(0, 5),
      ...serial.slice(0, 6),
      auditRefresh,
    ],
  ]) {
    const baseline = planTestJobs(discovered, selected, 2);
    expect(planTestJobs(discovered, selected, 2, { index: 1, total: 1 })).toEqual(baseline);
    const plans = Array.from({ length: 4 }, (_, offset) => {
      const shard = { index: offset + 1, total: 4 };
      const plan = planTestJobs(discovered, selected, 2, shard);
      expect(planTestJobs(discovered.toReversed(), selected.toReversed(), 2, shard)).toEqual(plan);
      for (const phase of ["parallel", "serial"] as const) {
        expect(
          baseline[phase].filter((job) =>
            plan[phase].some((candidate) => candidate.file === job.file && candidate.shard === job.shard),
          ),
        ).toEqual(plan[phase]);
      }
      return plan;
    });
    expect(plans.flatMap(units).sort()).toEqual(units(baseline));
    expect(plans.flatMap((plan) => plan.serial).filter(({ file }) => file === auditRefresh)).toEqual([
      { file: auditRefresh, shard: 0, shards: 1 },
    ]);
    expect(plans.flatMap((plan) => plan.parallel).map(({ file }) => file)).not.toContain(auditRefresh);
    for (const phase of ["parallel", "serial"] as const) {
      const counts = plans.map((plan) => plan[phase].length);
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    }
    const longCounts = plans.map(
      (plan) => plan.parallel.filter((job) => measuredLongest.includes(job.file)).length,
    );
    expect(longCounts.filter((count) => count > 0).length).toBeGreaterThanOrEqual(3);
  }
  const tiny = planTestJobs(ordinary, [], 2);
  const tinyShards = Array.from({ length: 4 }, (_, offset) =>
    planTestJobs(ordinary, [], 2, { index: offset + 1, total: 4 }),
  );
  expect(tinyShards.filter((plan) => units(plan).length === 0)).toHaveLength(2);
  expect(tinyShards.flatMap(units).sort()).toEqual(units(tiny));
});

test("a small mixed selection distributes both phase remainders across distinct shards", () => {
  const selected = ["tests/ship/runbook-waves.test.ts", measuredLongest[0]];
  const plans = Array.from({ length: 4 }, (_, offset) => {
    const shard = { index: offset + 1, total: 4 };
    const plan = planTestJobs(selected, selected, 2, shard);
    expect(planTestJobs(selected.toReversed(), selected.toReversed(), 2, shard)).toEqual(plan);
    return plan;
  });
  expect(plans.flatMap(units).sort()).toEqual(units(planTestJobs(selected, selected, 2)));
  expect(plans.map((plan) => units(plan).length).sort()).toEqual([0, 0, 1, 1]);
});
