import { expect, test } from "bun:test";
import { testWorkerCount } from "../../scripts/test-suite-scheduling";
import { join } from "node:path";
import { incrementalFixture } from "./incremental-fixture";
import { summary, waitFor, withSuite, runnerPid } from "./test-suite-fixture";

const files = [
  "tests/aaa/first.test.ts",
  "tests/aaa/second.test.ts",
  "tests/aaa/third.test.ts",
  "tests/ui/changes.test.ts",
  "tests/ui/session-sse.test.ts",
];

// The runner's fixture logs each attempt before executing the synthetic assertion.
const count = (file: string) =>
  `readFileSync(process.env.SUITE_EVENT_LOG, "utf8").trim().split("\\n").filter(line => JSON.parse(line).file === ${JSON.stringify(file)}).length`;

const recoveryScenarios: { failed: number[]; permanent: number[]; disabled: boolean }[] = [
  { failed: [], permanent: [], disabled: false },
  { failed: [0], permanent: [], disabled: false },
  { failed: [0, 1, 3], permanent: [], disabled: false },
  { failed: [0, 1, 3], permanent: [1], disabled: false },
  { failed: [0, 1, 2, 3], permanent: [], disabled: false },
  { failed: [0, 3], permanent: [], disabled: true },
];

test.each(recoveryScenarios)(
  "T20/T21 test:all recovers eligible failed files once ($failed, disabled=$disabled)",
  async ({ failed, permanent, disabled }) => {
    await withSuite(async (suite) => {
      for (const [index, file] of files.entries()) {
        suite.add(file, {
          fail: permanent.includes(index),
          inspect: failed.includes(index) ? `expect(${count(file)}).toBeGreaterThan(1);` : "",
        });
      }
      const mayRetry = failed.length > 0 && failed.length <= 3 && !disabled;
      const recovered = mayRetry ? failed.filter((index) => !permanent.includes(index)) : [];
      const result = await suite
        .run(files, "2", "test:all", {
          FORGE_TEST_FLAKY_RETRIES: disabled ? "0" : undefined,
        })
        .result();
      expect(result.code, result.output).toBe(failed.length === recovered.length ? 0 : 1);
      expect(summary(result.output).flaky_recovered.sort()).toEqual(recovered.map((i) => files[i]).sort());
      const events = suite.events();
      const initial = events.slice(0, files.length * 2);
      expect(
        initial
          .filter((e) => e.event === "start")
          .map((e) => e.file)
          .sort(),
      ).toEqual([...files].sort());
      expect(
        initial
          .filter((e) => e.event === "finish")
          .map((e) => e.file)
          .sort(),
      ).toEqual([...files].sort());
      const retries = events.slice(files.length * 2);
      expect(
        retries
          .filter((e) => e.event === "start")
          .map((e) => e.file)
          .sort(),
      ).toEqual(mayRetry ? failed.map((i) => files[i]).sort() : []);
      for (let i = 0; i < retries.length; i += 2) {
        expect(retries[i]).toMatchObject({ event: "start", shard: 0, shards: 1 });
        expect(retries[i + 1]).toMatchObject({ event: "finish", file: retries[i].file });
      }
    });
  },
  30_000,
);

test("T22 signal during file recovery stops remaining retries and preserves interruption", async () => {
  await withSuite(async (suite) => {
    for (const file of files.slice(0, 3)) {
      suite.add(file, {
        inspect: `
        if (${count(file)} === 1) expect(false).toBe(true);
        const priorRetries = readFileSync(process.env.SUITE_EVENT_LOG, "utf8").trim().split("\\n").length;
        if (priorRetries === 5) while (!existsSync(process.env.SUITE_RELEASE)) await Bun.sleep(20);
      `,
      });
    }
    const run = suite.run(files.slice(0, 3), "2", "test:all", { FORGE_TEST_FLAKY_RETRIES: undefined });
    await waitFor(() => suite.starts().length === 5, "second retry start");
    const secondRetry = suite.starts()[4];
    const runner = runnerPid(run.child.pid, secondRetry.pid);
    expect(runner).toBeDefined();
    process.kill(runner!, "SIGTERM");
    const result = await run.result();
    expect(result.code, result.output).toBe(143);
    expect(result.output).not.toMatch(/^test:all /m);
    expect(suite.starts()).toHaveLength(5);
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 30_000);

test.each([
  [12, 11.99, "", 8],
  [12, 12, "", 4],
  [12, 12.01, "", 4],
  [4, 4, "", 2],
  [1, 1, "", 1],
  [30, 30, "", 8],
  [12, 12, "7", 7],
  [12, 0, "7", 7],
] as const)(
  "T23 worker count with available=%d load=%d override=%s is %d",
  (parallelism, load, override, expected) => {
    expect(testWorkerCount(parallelism, load, override)).toBe(expected);
  },
);

test("T22 file retries and verification stage retries retain independent attempt limits", async () => {
  await withSuite(async (suite) => {
    const file = files[0];
    suite.add(file, { inspect: `expect(${count(file)}).toBeGreaterThan(3);` });
    const f = incrementalFixture();
    try {
      const r = f.initial([{ id: "check" }], { environment: "isolated" });
      f.edit(({ extensions }) => {
        extensions.stages.check.flaky_retries = 1;
        extensions.actions.check.argv[2] += `
          const result = Bun.spawnSync([${JSON.stringify(process.execPath)}, "run", "test:all", ${JSON.stringify(file)}], {
            cwd: ${JSON.stringify(suite.work)},
            env: {
              ...process.env,
              SUITE_EVENT_LOG: ${JSON.stringify(join(suite.root, "started"))},
              SUITE_COMPLETION_LOG: ${JSON.stringify(join(suite.root, "completed"))},
              SUITE_BUILD_LOG: ${JSON.stringify(join(suite.root, "build-log"))},
              SUITE_RELEASE: ${JSON.stringify(join(suite.root, "release-tests"))},
              TMPDIR: ${JSON.stringify(suite.temporary)},
              FORGE_TEST_WORKERS: "1",
              FORGE_TEST_FLAKY_RETRIES: "1",
            },
          });
          console.log(result.stdout.toString());
          console.error(result.stderr.toString());
          process.exit(result.exitCode ?? 1);
        `;
      });
      const result = f.verify(r, "--mode", "all", "--isolated");
      expect(result.code, result.err + result.out).toBe(0);
      expect(f.events().map(({ id }) => id)).toEqual(["check", "check"]);
      expect(suite.starts().map(({ file }) => file)).toEqual([file, file, file, file]);
      expect(f.evidence().at(-1)?.meta.stages[0]).toMatchObject({
        exit_code: 0,
        attempts: 2,
        flaky_recovered: true,
      });
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    } finally {
      f.s.cleanup();
    }
  });
}, 45_000);

test("T20 a sharded failed file is recovered as one exclusive unsharded test", async () => {
  await withSuite(async (suite) => {
    const file = "tests/ship/delivery.test.ts";
    suite.add(file, {
      inspect: `expect(process.env.FORGE_DELIVERY_SHARDS !== "1" && process.env.FORGE_DELIVERY_SHARD === "1").toBe(false);`,
    });
    const result = await suite.run([file], "2", "test:all", { FORGE_TEST_FLAKY_RETRIES: undefined }).result();
    expect(result.code, result.output).toBe(0);
    expect(summary(result.output).flaky_recovered).toEqual([file]);
    expect(
      suite
        .starts()
        .slice(0, 2)
        .map(({ shard, shards }) => [shard, shards])
        .sort(),
    ).toEqual([
      [0, 2],
      [1, 2],
    ]);
    expect(suite.starts().slice(2)).toEqual([expect.objectContaining({ file, shard: 0, shards: 1 })]);
    expect(suite.buildCount()).toBe(1);
  });
}, 30_000);
