import { expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processInfo, runnerPid, summary, waitFor, withSuite } from "./test-suite-fixture";

const delivery = "tests/ship/delivery.test.ts";
const ordinary = ["tests/aaa/first.test.ts", "tests/aaa/second.test.ts", "tests/aaa/third.test.ts"];
const serial = ["tests/ui/changes.test.ts", "tests/ui/session-sse.test.ts"];
const defaultWorkers = 8;
const lowLoad = `import { mock } from "bun:test";
import * as os from "node:os";
mock.module("node:os", () => ({ ...os, availableParallelism: () => 12, loadavg: () => [0, 0, 0] }));
`;

test("suite runner preserves delivery shard arguments and aggregate timing", async () => {
  await withSuite(async (suite) => {
    suite.add(delivery);
    const { code, output } = await suite.run([delivery], "2").result();
    expect(code, output).toBe(0);
    expect(
      suite
        .starts()
        .map(({ shard, shards }) => [shard, shards])
        .sort(),
    ).toEqual([
      [0, 2],
      [1, 2],
    ]);
    expect(suite.buildCount()).toBe(1);
    expect(suite.starts().map(({ bundle }) => bundle)).toEqual(["export {};", "export {};"]);
    expect(output).toMatch(/File tests\/ship\/delivery\.test\.ts shard 1\/2 \d+ms \(exit 0\)/);
    expect(output).toMatch(/File tests\/ship\/delivery\.test\.ts shard 2\/2 \d+ms \(exit 0\)/);
    expect(output).toMatch(/File tests\/ship\/delivery\.test\.ts \(all shards\) \d+ms/);
    expect(summary(output)).toMatchObject({ pass: 2, fail: 0, workers: 2 });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);

test.each([
  { setting: undefined, workers: defaultWorkers },
  { setting: "1", workers: 1 },
  { setting: "2", workers: 2 },
])(
  "suite runner dispatches at most $workers blocked tests",
  async ({ setting, workers }) => {
    await withSuite(async (suite) => {
      const files = Array.from({ length: workers + 1 }, (_, index) => `tests/fixture/file-${index}.test.ts`);
      for (const file of files) suite.add(file, { blocked: true });
      const preload = suite.privateFile("worker-load.ts", lowLoad);
      const run = suite.run(files, setting, "test:all", {}, preload);
      await waitFor(() => suite.starts().length >= workers, "blocked test workers");
      await Bun.sleep(150);
      const firstWave = suite.starts();
      expect(firstWave).toHaveLength(workers);
      expect(firstWave.every(({ pid }) => processInfo(pid)?.running)).toBe(true);
      suite.release();
      const { code, output } = await run.result();
      expect(code, output).toBe(0);
      expect(suite.starts()).toHaveLength(files.length);
      expect(summary(output)).toMatchObject({ pass: files.length, fail: 0, workers });
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test.each([
  { setting: "0", workers: defaultWorkers },
  { setting: "-2", workers: defaultWorkers },
  { setting: "2.5", workers: defaultWorkers },
  { setting: "invalid", workers: defaultWorkers },
  { setting: "999999999999999999999", workers: 32 },
])(
  "suite runner bounds worker override $setting",
  async ({ setting, workers }) => {
    await withSuite(async (suite) => {
      suite.add(ordinary[0]);
      const preload = suite.privateFile("worker-load.ts", lowLoad);
      const { code, output } = await suite.run([ordinary[0]], setting, "test:all", {}, preload).result();
      expect(code, output).toBe(0);
      expect(summary(output)).toMatchObject({ pass: 1, fail: 0, workers });
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test.each([
  { fail: false, code: 0 },
  { fail: true, code: 1 },
])(
  "test:unit forwards selected paths and preserves exit code $code",
  async ({ fail, code }) => {
    await withSuite(async (suite) => {
      suite.add(ordinary[0], { fail: !fail });
      suite.add(ordinary[1], { fail });
      const result = await suite
        .run([ordinary[1]], "1", "test:unit", { FORGE_TEST_FLAKY_RETRIES: "0" })
        .result();
      expect(result.code, result.output).toBe(code);
      expect(suite.starts().map(({ file }) => file)).toEqual([ordinary[1]]);
      expect(summary(result.output)).toMatchObject({ pass: 1 - code, fail: code, workers: 1 });
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test.each([
  { signal: "SIGTERM", code: 143, phase: "ordinary" },
  { signal: "SIGINT", code: 130, phase: "ordinary" },
  { signal: "SIGTERM", code: 143, phase: "serial" },
  { signal: "SIGINT", code: 130, phase: "serial" },
] as const)(
  "suite runner clears live process trees and its directory on $signal during $phase work",
  async ({ signal, code: expected, phase }) => {
    await withSuite(async (suite) => {
      const outside = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        const blocking = phase === "ordinary" ? ordinary : serial;
        const ready = phase === "ordinary" ? ordinary.slice(0, 2) : serial.slice(0, 1);
        for (const file of [...ordinary, ...serial]) {
          const blocked = blocking.includes(file);
          suite.add(file, { blocked, descendant: blocked });
        }
        const run = suite.run([...ordinary, ...serial], "2");
        await waitFor(
          () => suite.starts().filter(({ file }) => blocking.includes(file)).length >= ready.length,
          "active test processes",
        );
        const started = suite.starts();
        const active = started.filter(({ file }) => blocking.includes(file));
        expect(active.map(({ file }) => file).sort()).toEqual(ready);
        expect(suite.temporaryEntries()).toHaveLength(2);
        const pids = active.flatMap(({ pid, descendant }) => [pid, descendant!]);
        for (const pid of pids) expect(processInfo(pid)?.running).toBe(true);

        const runner = runnerPid(run.child.pid, active[0].pid);
        expect(runner).toBeDefined();
        process.kill(runner!, signal);
        const { code, output } = await run.result();
        expect(code, output).toBe(expected);
        expect(output).not.toMatch(/^test:all /m);
        expect(suite.starts()).toEqual(started);
        for (const pid of pids) expect(processInfo(pid)?.running ?? false).toBe(false);
        expect(processInfo(outside.pid)?.running).toBe(true);
        expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
      } finally {
        outside.kill("SIGKILL");
        await outside.exited;
      }
    });
  },
  15_000,
);

test.each([
  { entry: "test:unit", selection: "serial" },
  { entry: "test:all", selection: "mixed" },
])(
  "$entry dispatches the normalized $selection selection exactly once",
  async ({ entry, selection }) => {
    await withSuite(async (suite) => {
      const [a, b] = serial;
      const c = "tests/probe.spec.jsx";
      const d = "tests/verify/probe_test.mts";
      const e = "tests/verify/probe_spec.cjs";
      for (const file of [a, b, c, d, e, ordinary[0]]) suite.add(file);
      const selected = [b, join(realpathSync(suite.work), b), "./tests/ui/../ui/changes.test.ts", a];
      const mixed = selection === "mixed";
      const { code, output } = await suite
        .run(mixed ? [...selected, d, c, e] : selected, "1", entry)
        .result();
      expect(code, output).toBe(0);
      const expected = mixed ? [c, e, d, a, b] : [a, b];
      expect(suite.starts().map(({ file }) => file)).toEqual(expected);
      expect(summary(output)).toMatchObject({ pass: expected.length, fail: 0, workers: 1 });
      expect(suite.buildCount()).toBe(0);
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test.each(["empty discovery", "mixed valid and unknown selection"])(
  "runner rejects %s before build or fixture preparation",
  async (scenario) => {
    await withSuite(async (suite) => {
      suite.add("tests/ignored.ts");
      const files = scenario === "empty discovery" ? [] : [delivery, "tests/missing.test.ts"];
      if (files.length) suite.add(delivery);
      const { code, output } = await suite
        .run(files, "1", "test:all", {
          FORGE_FIXTURE_BUN_CACHE: join(suite.root, "missing-cache"),
        })
        .result();
      expect(code, output).not.toBe(0);
      expect(output).toContain("Unknown test file");
      expect(output).not.toContain("missing-cache");
      expect(output).not.toMatch(/^test:all /m);
      expect(suite.starts()).toEqual([]);
      expect(suite.buildCount()).toBe(0);
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test("suite failures in either phase still run every ordinary and serial file and report totals", async () => {
  await withSuite(async (suite) => {
    const buildRelease = join(suite.root, "release-build");
    suite.add(delivery, { extra: 'test.skip("skipped delivery check", () => {});' });
    suite.add(ordinary[0], {
      fail: true,
      extra:
        'test("passing ordinary check", () => {}); test("second failing ordinary check", () => expect(false).toBe(true));',
    });
    suite.add(ordinary[1]);
    suite.add(serial[0], { fail: true, extra: 'test.skip("skipped serial check", () => {});' });
    suite.add(serial[1], {
      blocked: true,
      extra: 'test("passing serial check", () => {}); test.skip("another skipped serial check", () => {});',
    });
    const clock = join(suite.root, "runner-clock");
    writeFileSync(clock, "0");
    const preload = suite.privateFile(
      "runner-clock.ts",
      `import { readFileSync } from "node:fs";
performance.now = () => Number(readFileSync(${JSON.stringify(clock)}, "utf8"));
`,
    );
    const run = suite.run(
      [delivery, ...ordinary.slice(0, 2), ...serial],
      "2",
      "test:all",
      { SUITE_HOLD_BUILD: buildRelease, FORGE_TEST_FLAKY_RETRIES: "0" },
      preload,
    );
    try {
      await waitFor(() => suite.buildCount() === 1, "blocked build");
      expect(suite.starts()).toEqual([]);
      writeFileSync(clock, "110");
      writeFileSync(buildRelease, "");
      await waitFor(() => suite.starts().some(({ file }) => file === serial[1]), "last serial job");
      writeFileSync(clock, "370");
    } finally {
      writeFileSync(buildRelease, "");
      suite.release();
    }
    const { code, output } = await run.result();
    expect(code, output).toBe(1);
    for (const file of [...ordinary.slice(0, 2), ...serial]) expect(output).toContain("File " + file);
    expect(
      suite
        .starts()
        .map(({ file }) => file)
        .slice(-2),
    ).toEqual(serial);
    const { wall_ms, ...totals } = summary(output);
    expect(totals).toEqual({ pass: 6, fail: 3, skip: 4, workers: 2, flaky_recovered: [] });
    expect(typeof wall_ms).toBe("number");
    expect(wall_ms).toBe(370);
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);

test("a rejected scheduler fails the runner, reports its reason and cleans up", async () => {
  await withSuite(async (suite) => {
    suite.add(ordinary[0]);
    suite.add(serial[0]);
    suite.privateFile(
      "scripts/test-suite-scheduling.ts",
      'export const testWorkerCount = () => 2; export async function runTestPhases() { throw new Error("fixture scheduling refused"); }',
    );
    const { code, output } = await suite.run([ordinary[0], serial[0]], "2").result();
    expect(code, output).not.toBe(0);
    expect(output).toContain("fixture scheduling refused");
    expect(output).not.toMatch(/^test:all /m);
    expect(suite.starts()).toEqual([]);
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);
