import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { incrementalFixture } from "./incremental-fixture";
import { summary, withSuite } from "./test-suite-fixture";

const jobIdentities = (jobs: { file: string; shard: number; shards: number }[]) =>
  jobs.map(({ file, shard, shards }) => JSON.stringify([file, shard, shards])).sort();

test("Q3-01 complementary suite shards cover the same jobs across different dynamic loads", async () => {
  await withSuite(async (suite) => {
    const files = [
      ...Array.from({ length: 12 }, (_, index) => `tests/aaa/file-${index}.test.ts`),
      "tests/ship/delivery.test.ts",
      "tests/ui/changes.test.ts",
      "tests/ui/session-sse.test.ts",
    ];
    for (const file of files) suite.add(file);
    const preload = (load: number) =>
      suite.privateFile(
        `load-${load}.ts`,
        `
import { mock } from "bun:test";
import * as os from "node:os";
mock.module("node:os", () => ({ ...os, availableParallelism: () => 12, loadavg: () => [${load}, 0, 0] }));
`,
      );
    const low = preload(0);
    const high = preload(12);
    const run = async (args: string[], load: string, workers: number) => {
      const offset = suite.starts().length;
      const result = await suite
        .run(args, undefined, "test:all", { FORGE_TEST_FLAKY_RETRIES: "0" }, load)
        .result();
      expect(result.code, result.output).toBe(0);
      const starts = suite.starts().slice(offset);
      expect(summary(result.output)).toMatchObject({ workers, pass: starts.length, fail: 0 });
      return starts;
    };
    const baseline = jobIdentities(await run(files, low, 8));
    for (const [first, second] of [
      [low, high],
      [high, low],
    ]) {
      const firstSlice = await run([...files, "--shard", "1/2"], first, first === low ? 8 : 4);
      const secondSlice = await run([...files, "--shard", "2/2"], second, second === low ? 8 : 4);
      expect(jobIdentities([...firstSlice, ...secondSlice])).toEqual(baseline);
    }
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 30_000);

test("B-03 a signal to the retry child stops further file retries", async () => {
  await withSuite(async (suite) => {
    const first = "tests/aaa/first.test.ts";
    const second = "tests/aaa/second.test.ts";
    suite.add(first, {
      inspect: `
      const starts = readFileSync(process.env.SUITE_EVENT_LOG, "utf8").trim().split("\\n").map(line => JSON.parse(line));
      if (starts.filter(row => row.file === ${JSON.stringify(first)}).length === 1) expect(false).toBe(true);
      process.kill(process.pid, "SIGTERM");
      await Bun.sleep(10000);
    `,
    });
    suite.add(second, { fail: true });
    const result = await suite
      .run([first, second], "1", "test:all", { FORGE_TEST_FLAKY_RETRIES: undefined })
      .result();
    expect(result.code, result.output).toBe(1);
    expect(suite.starts().map(({ file }) => file)).toEqual([first, second, first]);
    expect(summary(result.output)).toMatchObject({ pass: 0, fail: 1, flaky_recovered: [] });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 30_000);

test("Q3-02 a rejected retry launch preserves the last actual stage result and startup failure", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "check", inputs: ["input.txt"] }, { id: "after" }], {
      environment: "isolated",
    });
    f.edit(({ extensions }) => {
      extensions.stages.check.flaky_retries = 2;
      extensions.actions.check.argv[2] += `
        await Bun.write(checkout + "/input.txt", "changed by first attempt");
        process.exit(7);
      `;
    });
    const result = f.verify(r, "--mode", "all", "--isolated");
    expect(result.code, result.err + result.out).toBe(1);
    expect(f.events().map(({ id }) => id)).toEqual(["check"]);
    const receipt = f.evidence().at(-1)!;
    expect(receipt).toMatchObject({
      status: "fail",
      meta: {
        startup_failure: true,
        failed_phase: "stage check",
        stages: [{ stage: "check", exit_code: 7 }],
      },
    });
    const row = receipt.meta.stages[0];
    expect(row).not.toHaveProperty("attempts");
    expect(row).not.toHaveProperty("flaky_recovered");
    expect(readFileSync(String(receipt.meta.log_path), "utf8") + result.err).toMatch(
      /checkout file has changed: input\.txt/,
    );
  } finally {
    f.s.cleanup();
  }
}, 30_000);
