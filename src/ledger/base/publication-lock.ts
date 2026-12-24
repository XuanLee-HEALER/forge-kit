import { loadDarwinSymbols } from "../../shared/darwin-syscalls";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

type Flock = (fd: number, operation: number) => number;
let flock: Flock | null | undefined;

/** Lazily resolve Darwin flock, caching unavailable symbols. */
function resolveFlock(): Flock | null {
  if (process.platform !== "darwin") return null;
  if (flock === undefined) {
    try {
      flock = loadDarwinSymbols({ flock: { args: ["i32", "i32"], returns: "i32" } }).flock;
    } catch {
      flock = null;
    }
  }
  return flock;
}

/** Acquire an exclusive advisory lock on an already opened descriptor. */
export function lockFileDescriptor(fd: number, nonBlocking: boolean): boolean | null {
  const lock = resolveFlock();
  const exclusive = 2;
  const tryOnly = 4;
  return lock ? lock(fd, exclusive | (nonBlocking ? tryOnly : 0)) === 0 : null;
}

/** Coordinate publication on the existing ledger directory, independently of SQLite's file locks. */
export function withLedgerPublicationLock<T>(
  path: string,
  operation: () => T,
  nonBlocking = false,
): T | null {
  if (!path || path === ":memory:") return nonBlocking ? null : operation();
  if (process.platform !== "darwin") {
    if (nonBlocking) return null;
    throw new Error("Ledger publication lock is unavailable");
  }
  if (!resolveFlock()) return nonBlocking ? null : operation();
  const directory = realpathSync.native(dirname(path));
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const locked = lockFileDescriptor(fd, nonBlocking);
    if (locked === null) return nonBlocking ? null : operation();
    if (!locked) {
      if (nonBlocking) return null;
      throw new Error("Ledger publication lock is unavailable");
    }
    const opened = fstatSync(fd);
    const visible = lstatSync(directory);
    if (!opened.isDirectory() || visible.dev !== opened.dev || visible.ino !== opened.ino)
      throw new Error("Ledger publication lock changed");
    return operation();
  } finally {
    closeSync(fd);
  }
}
