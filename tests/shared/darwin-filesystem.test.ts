import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sessionDirectories } from "../../src/ui/sessions/session-file";
import { safeRoot } from "../../src/rollout/rollout-record-reader";
import { withBoundDirectory } from "../../src/shared/fs-safe-directory";
import { withLedgerPublicationLock } from "../../src/ledger/base/publication-lock";

test("S4-01 rejects replacing a bound directory without touching either tree and allows retry", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-bound-directory-"));
  try {
    const target = join(root, "target");
    const displaced = join(root, "old-target");
    mkdirSync(target);
    writeFileSync(join(target, "record"), "original");
    expect(() =>
      withBoundDirectory(root, ["target"], (directory) => {
        renameSync(target, displaced);
        mkdirSync(target);
        writeFileSync(join(target, "record"), "replacement");
        directory.rename("record", "published");
      }),
    ).toThrow("Directory changed");
    expect(readFileSync(join(displaced, "record"), "utf8")).toBe("original");
    expect(readFileSync(join(target, "record"), "utf8")).toBe("replacement");
    withBoundDirectory(root, ["target"], (directory) => directory.rename("record", "published"));
    expect(readFileSync(join(target, "published"), "utf8")).toBe("replacement");
    expect(readFileSync(join(displaced, "record"), "utf8")).toBe("original");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S4-02 publication lock refuses a concurrent attempt and releases after a callback throws", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-publication-lock-"));
  const path = join(root, "ledger.sqlite");
  let attempted = false;
  const operation = () => {
    attempted = true;
  };
  try {
    expect(() =>
      withLedgerPublicationLock(path, () => {
        expect(withLedgerPublicationLock(path, operation, true)).toBeNull();
        expect(attempted).toBe(false);
        throw new Error("fixture callback failed");
      }),
    ).toThrow("fixture callback failed");
    expect(withLedgerPublicationLock(path, () => "released", true)).toBe("released");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S4-02 rejects non-Darwin directory and lock operations in an isolated process", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-platform-"));
  try {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { openSync, closeSync, constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sessionDirectories } from "../../src/ui/sessions/session-file";
import { safeRoot } from "../../src/rollout/rollout-record-reader";
import { withBoundDirectory } from ${JSON.stringify(join(import.meta.dir, "../../src/shared/fs-safe-directory.ts"))};
import { lockFileDescriptor, withLedgerPublicationLock } from ${JSON.stringify(join(import.meta.dir, "../../src/ledger/base/publication-lock.ts"))};
Object.defineProperty(process, "platform", { value: "linux" });
const root = process.argv[1];
let entered = false;
let failure;
try { withBoundDirectory(root, [], () => { entered = true; }); } catch (error) { failure = error.message; }
const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
try {
  const lock = lockFileDescriptor(fd, true);
  const publication = withLedgerPublicationLock(join(root, "ledger.sqlite"), () => { entered = true; }, true);
  let blockingFailure;
  try { withLedgerPublicationLock(join(root, "ledger.sqlite"), () => { entered = true; }); } catch (error) { blockingFailure = error.message; }
  const memory = withLedgerPublicationLock(":memory:", () => "memory");
  console.log(JSON.stringify({ entered, failure, lock, publication, blockingFailure, memory }));
} finally { closeSync(fd); }`,
        root,
      ],
      { timeout: 5000 },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      entered: false,
      failure: "Descriptor-relative filesystem operations are unavailable on this platform",
      lock: null,
      publication: null,
      blockingFailure: "Ledger publication lock is unavailable",
      memory: "memory",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S4-02 rejects a mismatched visible directory identity and releases the actual lock", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-lock-identity-"));
  try {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { mock } from "bun:test";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";
const directory = fs.realpathSync(process.argv[1]);
let mismatched = true;
const original = fs.lstatSync;
mock.module("node:fs", () => ({
  ...fs,
  lstatSync: (path, ...rest) => {
    const stat = original(path, ...rest);
    if (path === directory && mismatched) stat.ino += 1;
    return stat;
  },
}));
const { withLedgerPublicationLock } = await import(${JSON.stringify(join(import.meta.dir, "../../src/ledger/base/publication-lock.ts"))});
const path = join(directory, "ledger.sqlite");
let entered = false;
let failure;
try { withLedgerPublicationLock(path, () => { entered = true; }); } catch (error) { failure = error.message; }
mismatched = false;
const retry = withLedgerPublicationLock(path, () => "released", true);
console.log(JSON.stringify({ entered, failure, retry }));`,
        root,
      ],
      { timeout: 5000 },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      entered: false,
      failure: "Ledger publication lock changed",
      retry: "released",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Darwin session readers preserve their lexical directory aliases and distinct missing-directory semantics", () => {
  const root = mkdtempSync(join("/tmp", "forge-session-alias-"));
  const original = process.env.FORGE_CODEX_SESSIONS_DIR;
  try {
    mkdirSync(join(root, "actual"));
    symlinkSync(join(root, "actual"), join(root, "alias"));
    const cases = [
      ["/tmp", "/private/tmp"],
      ["/var", "/private/var"],
      ["/private/tmp", "/private/tmp"],
      ["/private/var", "/private/var"],
      ["/tmp-fixture-missing", null],
      ["/var-fixture-missing", null],
      [root, `/private${root}`],
      [`${root}/actual`, `/private${root}/actual`],
      [`${root}/missing/tail`, null],
      [`${root}/alias/../actual`, `/private${root}/actual`],
    ] as const;
    for (const [path, expected] of cases) {
      process.env.FORGE_CODEX_SESSIONS_DIR = path;
      const normalized = resolve(path);
      const lexical = /^\/(?:tmp|var)(?:\/|$)/.test(normalized) ? `/private${normalized}` : normalized;
      expect(sessionDirectories()).toEqual([lexical, join(dirname(lexical), "archived_sessions")]);
      expect(safeRoot(path)).toBe(expected);
    }
    process.env.FORGE_CODEX_SESSIONS_DIR = `${root}/alias`;
    expect(sessionDirectories()[0]).toBe(`/private${root}/alias`);
    expect(() => safeRoot(`${root}/alias`)).toThrow("Unreadable session directory");
    expect(safeRoot(`${root}/actual`)).toBe(`/private${root}/actual`);
  } finally {
    if (original === undefined) delete process.env.FORGE_CODEX_SESSIONS_DIR;
    else process.env.FORGE_CODEX_SESSIONS_DIR = original;
    rmSync(root, { recursive: true, force: true });
  }
});
