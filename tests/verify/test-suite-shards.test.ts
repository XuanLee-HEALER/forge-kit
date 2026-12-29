import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { planTestJobs, type TestJob } from "../../scripts/test-suite-plan";
import { kit } from "../helpers/sandbox";
import { summary, withSuite } from "./test-suite-fixture";

const delivery = "tests/ship/delivery.test.ts";
const ordinary = Array.from({ length: 6 }, (_, index) => `tests/aaa/file-${index}.test.ts`);
const serial = [
  "tests/ui/browser.test.ts",
  "tests/ui/changes.test.ts",
  "tests/ui/history-http.test.ts",
  "tests/ui/relationships-http.test.ts",
  "tests/ui/session-http.test.ts",
  "tests/ui/session-sse.test.ts",
  "tests/ui/sse-updates.test.ts",
  "tests/ui/observatory-boundaries.test.ts",
];
const jobs = (items: TestJob[]) =>
  items.map(({ file, shard, shards }) => JSON.stringify([file, shard, shards])).sort();

function setupJust(suite: Parameters<Parameters<typeof withSuite>[0]>[0]) {
  const just = Bun.which("just");
  if (!just) throw new Error("just must be installed");
  symlinkSync(just, join(suite.bin, "just"));
  for (const file of ["justfile", "scripts/test-with-historical-fixtures.ts"])
    suite.privateFile(file, readFileSync(join(kit, file), "utf8"));
}

test("actual sharded execution preserves internal identities, phase barriers, serial exclusion, and failures", async () => {
  await withSuite(async (suite) => {
    setupJust(suite);
    const selected = [...ordinary, ...serial, delivery];
    for (const file of selected)
      suite.add(file, { fail: file === ordinary[0], inspect: "await Bun.sleep(20);" });
    suite.add("tests/unselected.test.ts", { fail: true });
    const baseline = planTestJobs(selected, selected, 2);
    const actual: TestJob[] = [];
    for (let index = 1; index <= 4; index++) {
      const plan = planTestJobs(selected, selected, 2, { index, total: 4 });
      const start = suite.events().length;
      const result = await suite
        .run([...selected.toReversed(), selected[0], "--shard", `${index}/4`], "2", "just", {
          FORGE_TEST_FLAKY_RETRIES: "0",
        })
        .result();
      const expected = [...plan.parallel, ...plan.serial];
      const failures = expected.filter((job) => job.file === ordinary[0]).length;
      expect(result.code, result.output).toBe(failures ? 1 : 0);
      expect(summary(result.output)).toMatchObject({
        pass: expected.length - failures,
        fail: failures,
        workers: 2,
      });
      const events = suite.events().slice(start);
      const starts = events.filter((event) => event.event === "start");
      expect(jobs(starts)).toEqual(jobs(expected));
      expect(jobs(events.filter((event) => event.event === "finish"))).toEqual(jobs(expected));
      actual.push(...starts);
      const firstSerial = events.findIndex((event) => serial.includes(event.file));
      expect(firstSerial).toBe(plan.parallel.length * 2);
      expect(events.slice(firstSerial)).toEqual(
        plan.serial.flatMap((job) => [
          { event: "start", ...job },
          { event: "finish", ...job },
        ]),
      );
    }
    expect(jobs(actual)).toEqual(jobs([...baseline.parallel, ...baseline.serial]));
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 30_000);

test("just runner and historical wrapper preserve 1/1, empty slices, selection, and fixture environment", async () => {
  await withSuite(async (suite) => {
    setupJust(suite);
    const archive = suite.privateFile("fixture.tar", "historical fixture");
    const prepLog = join(suite.root, "prepared");
    suite.privateFile(
      "scripts/prepare-historical-fixtures.ts",
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(prepLog)}, "prepare\\n");
console.log(JSON.stringify({manifest: [{name: "FORGE_V6_TEST_ARCHIVE", path: ${JSON.stringify(archive)}, sha256: "unused"}], built: 1, reused: 0}));
`,
    );
    const file = "tests/upgrade/ledger-parent.test.ts";
    suite.add(file, {
      inspect: `expect(readFileSync(process.env.FORGE_V6_TEST_ARCHIVE, "utf8")).toBe("historical fixture");`,
    });
    suite.add(ordinary[0]);
    for (const shard of [[], ["--shard", "1/1"]]) {
      const before = suite.starts().length;
      const result = await suite.run(shard, "2", "just", { FORGE_V6_TEST_ARCHIVE: archive }).result();
      expect(result.code, result.output).toBe(0);
      expect(summary(result.output)).toMatchObject({ pass: 2, fail: 0, skip: 0, workers: 2 });
      expect(jobs(suite.starts().slice(before))).toEqual(
        jobs([
          { file, shard: 0, shards: 1 },
          { file: ordinary[0], shard: 0, shards: 1 },
        ]),
      );
    }
    for (const shard of [[], ["--shard", "1/1"]]) {
      const before = suite.starts().length;
      const result = await suite.run([...shard, file, file], "2", "historical").result();
      expect(result.code, result.output).toBe(0);
      expect(summary(result.output)).toMatchObject({ pass: 1, fail: 0, workers: 2 });
      expect(suite.starts().slice(before)).toMatchObject([{ file, shard: 0, shards: 1 }]);
    }
    expect(readFileSync(prepLog, "utf8")).toBe("prepare\nprepare\n");
    const before = suite.starts().length;
    for (const entry of ["just", "historical"]) {
      for (let index = 1; index <= 4; index++) {
        const plan = planTestJobs([ordinary[0]], [], 2, { index, total: 4 });
        const result = await suite.run(["--shard", `${index}/4`, ordinary[0]], "2", entry).result();
        expect(result.code, result.output).toBe(0);
        expect(summary(result.output)).toMatchObject({ pass: plan.parallel.length, fail: 0, workers: 2 });
      }
    }
    expect(
      suite
        .starts()
        .slice(before)
        .map((job) => job.file),
    ).toEqual([ordinary[0], ordinary[0]]);
    const unknown = await suite.run(["--shard", "1/4", "tests/missing.test.ts"], "2", "just").result();
    expect(unknown.code).not.toBe(0);
    expect(unknown.output).toContain("Unknown test file");
    suite.add(ordinary[0], { fail: true });
    const failed = await suite.run(["--shard=1/1", ordinary[0]], "2", "historical").result();
    expect(failed.code, failed.output).toBe(1);
    expect(summary(failed.output)).toMatchObject({ pass: 0, fail: 1 });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 30_000);

test("invalid public shard arguments exit before starting tests or preparing historical fixtures", async () => {
  await withSuite(async (suite) => {
    setupJust(suite);
    suite.add(ordinary[0]);
    const prepLog = join(suite.root, "prepared");
    suite.privateFile(
      "scripts/prepare-historical-fixtures.ts",
      `
await Bun.write(${JSON.stringify(prepLog)}, "unexpected preparation");
console.log(JSON.stringify({manifest: [], built: 0, reused: 0}));
`,
    );
    const invalid = [
      ["--shard"],
      ["--shard", "1/4", "--shard=2/4"],
      ...["0/4", "5/4", "1.2/4", "1/4e1", "1/9007199254740993"].map((value) => ["--shard", value]),
    ];
    for (const entry of ["just", "historical"]) {
      for (const args of invalid) {
        const result = await suite.run(args, "2", entry).result();
        expect(result.code, result.output).not.toBe(0);
        expect(result.output).toMatch(/shard/i);
        expect(result.output).not.toContain(suite.root);
        expect(result.output).not.toContain(realpathSync(suite.root));
        expect(suite.starts()).toEqual([]);
        expect(existsSync(prepLog)).toBe(false);
      }
    }
  });
}, 30_000);
