import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summary, withSuite } from "./test-suite-fixture";

const delivery = "tests/ship/delivery.test.ts";
const ledgerParent = "tests/upgrade/ledger-parent.test.ts";
const ordinary = "tests/probe.test.ts";

test("a single delivery worker receives one shard and the readable runner bundle", async () => {
  await withSuite(async (suite) => {
    suite.add(delivery);
    const { code, output } = await suite.run([delivery], "1").result();
    expect(code, output).toBe(0);
    expect(suite.starts()).toMatchObject([{ shard: 0, shards: 1, bundle: "export {};" }]);
    expect(suite.buildCount()).toBe(1);
    expect(output).toMatch(/File tests\/ship\/delivery\.test\.ts \(all shards\) \d+ms/);
    expect(summary(output)).toMatchObject({ pass: 1, fail: 0, workers: 1 });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);

test("ledger-parent receives a writable archive copy and other selections skip preparation", async () => {
  await withSuite(async (suite) => {
    const archive = join(suite.root, "archive.tar");
    writeFileSync(archive, "original archive", { mode: 0o444 });
    suite.add(ledgerParent, {
      inspect: `const copy = process.env.FORGE_V6_TEST_ARCHIVE;
expect(readFileSync(copy, "utf8")).toBe("original archive");
await Bun.write(copy, "updated private copy");
expect(readFileSync(copy, "utf8")).toBe("updated private copy");`,
    });
    const result = await suite
      .run([ledgerParent], "1", "test:all", { FORGE_V6_TEST_ARCHIVE: archive })
      .result();
    expect(result.code, result.output).toBe(0);
    expect(summary(result.output)).toMatchObject({ pass: 1, fail: 0, workers: 1 });
    const copy = suite.starts()[0].archive!;
    expect(copy).toStartWith(suite.temporary + "/");
    expect(existsSync(copy)).toBe(false);
    expect(readFileSync(archive, "utf8")).toBe("original archive");
    expect(statSync(archive).mode & 0o777).toBe(0o444);

    suite.add(ordinary);
    const noArchive = await suite
      .run([ordinary], "1", "test:all", {
        FORGE_V6_TEST_ARCHIVE: join(suite.root, "not-present"),
      })
      .result();
    expect(noArchive.code, noArchive.output).toBe(0);
    expect(suite.starts().at(-1)).toMatchObject({ file: ordinary, bundle: "" });
    expect(suite.buildCount()).toBe(0);
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);

test.each([
  { input: "directory", error: "FORGE_FIXTURE_BUN_CACHE must point to a regular file" },
  { input: "wrong digest", error: "FORGE_FIXTURE_BUN_CACHE SHA-256 mismatch" },
  { input: "failed build", error: "fixture build refused" },
])(
  "preparation rejects $input before dispatch and cleans only its own files",
  async ({ input, error }) => {
    await withSuite(async (suite) => {
      suite.add(delivery);
      suite.add(ordinary);
      const wrongDigest = join(suite.root, "wrong-digest.tar");
      writeFileSync(wrongDigest, "deliberately unpinned");
      const result = await suite
        .run([delivery, ordinary], "2", "test:all", {
          FORGE_FIXTURE_BUN_CACHE:
            input === "directory" ? suite.root : input === "wrong digest" ? wrongDigest : undefined,
          SUITE_FAIL_BUILD: input === "failed build" ? "1" : undefined,
        })
        .result();
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain(error);
      expect(result.output).not.toMatch(/^test:all /m);
      expect(suite.starts()).toEqual([]);
      expect(suite.buildCount()).toBe(input === "failed build" ? 1 : 0);
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test("a separately pinned sample cache is unpacked and passed to ordinary and upgrade jobs", async () => {
  await withSuite(async (suite) => {
    const source = join(suite.root, "cache-source");
    const archive = join(suite.root, "cache.tar");
    mkdirSync(source);
    writeFileSync(join(source, "cached-package"), "fixture data");
    const tar = Bun.spawnSync(["tar", "-cf", archive, "-C", source, "cached-package"], { timeout: 5_000 });
    expect(tar.exitCode, tar.stderr.toString()).toBe(0);

    // Use the same SHA validation and extraction path with an independent, tiny pinned archive.
    const pinnedDigest = "7dd084fd7f4130c7c69bf37a9eed31ee90c927d4a4b2a3e3f237e14fe4fe155d";
    const runner = "scripts/test-all.ts";
    const original = readFileSync(join(suite.work, runner), "utf8");
    const digest = Bun.CryptoHasher.hash("sha256", readFileSync(archive), "hex");
    expect(original.split(pinnedDigest)).toHaveLength(2);
    suite.privateFile(runner, original.replace(pinnedDigest, digest));

    const inspect = `const cache = process.env.FORGE_TEST_HISTORICAL_BUN_CACHE;
expect(readFileSync(cache + "/cached-package", "utf8")).toBe("fixture data");`;
    const upgrade = "tests/upgrade/probe.test.ts";
    suite.add(ordinary, { inspect: inspect + "expect(process.env.BUN_INSTALL_CACHE_DIR).toBeUndefined();" });
    suite.add(upgrade, { inspect: inspect + "expect(process.env.BUN_INSTALL_CACHE_DIR).toBe(cache);" });
    const { code, output } = await suite
      .run([ordinary, upgrade], "2", "test:all", {
        FORGE_FIXTURE_BUN_CACHE: archive,
      })
      .result();
    expect(code, output).toBe(0);
    expect(summary(output)).toMatchObject({ pass: 2, fail: 0, workers: 2 });
    const starts = suite.starts();
    const cache = starts[0].historicalCache!;
    expect(cache).toStartWith(suite.temporary + "/");
    expect(starts.find(({ file }) => file === ordinary)).toMatchObject({
      historicalCache: cache,
      installCache: null,
    });
    expect(starts.find(({ file }) => file === upgrade)).toMatchObject({
      historicalCache: cache,
      installCache: cache,
    });
    expect(suite.buildCount()).toBe(0);
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);
