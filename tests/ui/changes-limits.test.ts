import { expect, spyOn, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PatchCache } from "../../src/ui/changes/patch-cache";
import { backgroundObservation } from "./background-observation";
import { type Changes, changesFixture, type Diff } from "./changes-fixture";
import { writeFixtureFile } from "./http-fixture";

const cap = 200 * 1024;
const secret = "SYNTHETIC_PATCH_SECRET_0D36";
const rawPath = "API_TOKEN=" + secret + ".txt";
const binaryBytes = Buffer.from("\x00BINARY_CANARY_D26C\x00");

test("G04 bounds UTF-8 patch collection and redacts immutable entries before caching", async () => {
  const f = changesFixture();
  const background = backgroundObservation("patch");
  const cacheWrite = spyOn(PatchCache.prototype, "set");
  try {
    const dir = f.a.path;
    const mirror = join(dir, "mirror");
    f.configure(dir, [".", "mirror"]);
    f.init(dir);
    const touch = (path: string, value: string | Uint8Array) => writeFixtureFile(join(dir, path), value);
    touch("low.txt", "base\n");
    touch("second.txt", "base second\n");
    touch("eof.txt", "old");
    const base = f.commit(dir, "Base", ["low.txt", "second.txt", "eof.txt"]);
    const prefix = "unchanged\n";
    const low = "é".repeat((cap - 512) / 2);
    touch("low.txt", prefix + "API_TOKEN=" + secret + "\n" + low + "\n");
    // The marker straddles 200 KiB after adding Git's header and hunk prefix.
    const cross = "é".repeat((cap - 256) / 2) + " API_TOKEN=" + secret.repeat(16);
    touch("over.txt", cross + "\n" + "日".repeat(512) + "\n");
    touch("huge.txt", ("read-limit éé " + "a".repeat(230) + "\n").repeat(45_000));
    touch("binary.dat", binaryBytes);
    touch(rawPath, "redacted filename with readable content\n");
    const first = f.commit(dir, "First API_TOKEN=" + secret, [
      "binary.dat",
      "huge.txt",
      "low.txt",
      "over.txt",
      rawPath,
    ]);
    touch("low.txt", prefix + "API_TOKEN=" + secret + "\n" + low + "\nlast\n");
    touch("second.txt", "head second\n");
    touch("eof.txt", "new");
    const head = f.commit(dir, "Second", ["low.txt", "second.txt", "eof.txt"]);
    const lowPatch = f.git(dir, ["diff-tree", "--no-commit-id", "-r", "-p", base, head, "--", "low.txt"]);
    const overPatch = f.git(dir, ["diff-tree", "--no-commit-id", "-r", "-p", base, head, "--", "over.txt"]);
    expect(Buffer.byteLength(lowPatch)).toBeLessThan(cap);
    expect(Buffer.byteLength(overPatch)).toBeGreaterThan(cap);
    const source = Buffer.from(overPatch);
    const valueStart = source.indexOf(secret);
    expect(valueStart).toBeLessThan(cap);
    expect(valueStart + secret.length * 16).toBeGreaterThan(cap);
    f.git(dir, ["clone", "-b", "feature", dir, mirror]);
    f.mount("limits", [
      { repo: ".", branch: "feature", base_sha: base, head_sha: head, worktree: dir },
      { repo: "mirror", branch: "feature", base_sha: base, head_sha: head, worktree: mirror },
    ]);
    const server = f.start();
    const diff = (path: string, query: Record<string, string> = {}) =>
      f.http.json<Diff>(server, f.request("limits", "diff", { path, ...query }));
    const listing = await f.http.json<Changes>(server, f.request("limits", "changes"));
    expect(JSON.stringify(listing)).not.toContain(secret);
    expect(listing.commits).toContainEqual({ sha: first, title: "First API_TOKEN=***" });
    const visiblePath = listing.files.find(({ path }) => path.startsWith("API_TOKEN="))?.path;
    expect(visiblePath).toBe("API_TOKEN=***");
    expect((await diff(visiblePath!)).hunks[0]?.lines[0]?.text).toBe(
      "redacted filename with readable content",
    );

    const binary = await diff("binary.dat");
    expect(binary).toMatchObject({ path: "binary.dat", binary: true, hunks: [] });
    expect(binary.raw_patch).toBeUndefined();
    expect(JSON.stringify(binary)).not.toContain("BINARY_CANARY_D26C");

    const unterminated = await diff("eof.txt");
    const marker = {
      type: "no-newline",
      old_line: null,
      new_line: null,
      text: "\\ No newline at end of file",
    };
    expect(unterminated.hunks[0]?.lines).toEqual([
      { type: "delete", old_line: 1, new_line: null, text: "old" },
      marker,
      { type: "add", old_line: null, new_line: 1, text: "new" },
      marker,
    ]);
    const before = f.patches();
    const normal = await diff("low.txt");
    expect(normal).toMatchObject({ available: true, binary: false, truncated: false });
    expect(normal.hunks.flatMap(({ lines }) => lines.map(({ text }) => text))).toEqual([
      "base",
      "unchanged",
      "API_TOKEN=***",
      low,
      "last",
    ]);
    expect(JSON.stringify(normal)).not.toMatch(new RegExp(secret + "|\uFFFD"));
    expect(f.patches()).toBe(before + 1);
    expect(await diff("low.txt")).toEqual(normal);
    expect(f.patches()).toBe(before + 1);

    const over = await diff("over.txt");
    expect(over).toMatchObject({ available: true, binary: false, truncated: true });
    expect(over.warnings.join(" ")).toMatch(/truncat|limit|200/i);
    expect(JSON.stringify(over)).not.toMatch(new RegExp(secret + "|\uFFFD"));
    expect(Buffer.byteLength(over.raw_patch ?? "")).toBeLessThanOrEqual(cap);
    const huge = await diff("huge.txt");
    expect(huge).toMatchObject({ available: true, truncated: true });
    expect(statSync(f.hugeOutput).size).toBeGreaterThanOrEqual(cap);
    // tee can write ahead up to the subprocess and OS pipe buffers.
    expect(statSync(f.hugeOutput).size).toBeLessThan(cap * 24);

    const afterHuge = f.patches();
    const singleFirst = await diff("low.txt", { mode: "commit", commit: first });
    expect(singleFirst).toMatchObject({ mode: "commit", commit: first });
    expect(singleFirst.hunks.flatMap(({ lines }) => lines).some(({ text }) => text === "last")).toBe(false);
    expect(f.patches()).toBe(afterHuge + 1);
    expect(await diff("low.txt", { mode: "commit", commit: first })).toEqual(singleFirst);
    expect(f.patches()).toBe(afterHuge + 1);
    const singleSecond = await diff("low.txt", { mode: "commit", commit: head });
    expect(singleSecond).toMatchObject({ mode: "commit", commit: head });
    expect(singleSecond.hunks.flatMap(({ lines }) => lines).some(({ text }) => text === "last")).toBe(true);
    expect((await diff("low.txt", { repo: "mirror" })).repo).toBe("mirror");
    expect((await diff("second.txt")).path).toBe("second.txt");
    expect(f.patches()).toBe(afterHuge + 4);

    f.ledger.db
      .query("UPDATE task_repos SET base_sha = ? WHERE task_id = 'limits' AND repo = '.'")
      .run(first);
    const changedBase = await diff("low.txt");
    expect(changedBase).toMatchObject({ base_sha: first, head_sha: head, added: 1, deleted: 0 });
    expect(f.patches()).toBe(afterHuge + 5);
    f.ledger.db
      .query("UPDATE task_repos SET base_sha = ?, head_sha = ? WHERE task_id = 'limits' AND repo = '.'")
      .run(base, first);
    const changedHead = await diff("low.txt");
    expect(changedHead).toMatchObject({ base_sha: base, head_sha: first });
    expect(changedHead.hunks.flatMap(({ lines }) => lines).some(({ text }) => text === "last")).toBe(false);
    expect(f.patches()).toBe(afterHuge + 6);
    const cached = [...cacheWrite.mock.calls, ...background.read("patch")];
    expect(cached.length).toBeGreaterThan(0);
    for (const args of cached) expect(JSON.stringify(args)).not.toContain(secret);

    const policy = join(dir, ".workbench/ship-policy.yaml");
    const savedPolicy = readFileSync(policy);
    writeFixtureFile(policy, "fast_track: [ API_TOKEN=" + secret + "\n");
    const withWarning = await f.http.json<Changes>(server, f.request("limits", "changes"));
    expect(withWarning.warnings.join(" ")).toMatch(/restricted paths|policy/i);
    expect(JSON.stringify(withWarning)).not.toContain(secret);
    writeFixtureFile(policy, savedPolicy);
  } finally {
    cacheWrite.mockRestore();
    await f.close();
    background.restore();
  }
}, 45_000);

test("G04 evicts least-recently-used patches independently at 64 entries and 8 MiB", () => {
  const count = new PatchCache<string>();
  for (let n = 0; n < 64; n++) count.set(String(n), "patch");
  expect(count.get("0")).toBe("patch");
  count.set("64", "new");
  expect(count.get("1")).toBeUndefined();
  expect(count.get("0")).toBe("patch");
  expect(count.get("64")).toBe("new");

  const bytes = new PatchCache<string>();
  const twoMiB = "é".repeat((2 * 1024 * 1024 - 16) / 2);
  for (const key of ["a", "b", "c", "d"]) bytes.set(key, twoMiB);
  expect(bytes.get("a")).toBe(twoMiB);
  bytes.set("e", "x".repeat(65));
  expect(bytes.get("b")).toBeUndefined();
  expect(bytes.get("a")).toBe(twoMiB);
  expect(bytes.get("c")).toBe(twoMiB);
  expect(bytes.get("e")).toBe("x".repeat(65));

  const small = new PatchCache<string>(64, 20);
  small.set("keep", "yes");
  small.set("large", "é".repeat(20));
  expect(small.get("large")).toBeUndefined();
  expect(small.get("keep")).toBe("yes");
});
