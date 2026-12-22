import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { planTestJobs } from "../../scripts/test-suite-plan";
import { runTestPhases } from "../../scripts/test-suite-scheduling";
import { kit, sandbox } from "../helpers/sandbox";
import { summary, withSuite } from "./test-suite-fixture";

const delivery = "tests/ship/delivery.test.ts";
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
  "changes-recovery",
  "changes",
  "history-http",
  "observatory-boundaries",
  "observatory-limits",
  "relationships-http",
  "session-http",
  "session-sse",
  "sse-updates",
].map((name) => `tests/ui/${name}.test.ts`);
const serial = ["tests/guard/default-branch.test.ts", ...serialUi];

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
