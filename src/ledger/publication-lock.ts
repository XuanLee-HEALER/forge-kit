import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

type Flock = (fd: number, operation: number) => number;
let flock: Flock | null | undefined;

/** Coordinate publication on the existing ledger directory, independently of SQLite's file locks. */
export function withLedgerPublicationLock<T>(
  path: string,
  operation: () => T,
  nonBlocking = false,
): T | null {
  const library = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
  if (!path || path === ":memory:" || !["linux", "darwin"].includes(process.platform))
    return nonBlocking ? null : operation();
  if (flock === undefined) {
    try {
      const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
      flock = dlopen(library, {
        flock: { args: [FFIType.int, FFIType.int], returns: FFIType.int },
      }).symbols.flock;
    } catch {
      flock = null;
    }
  }
  if (!flock) return nonBlocking ? null : operation();
  const directory = realpathSync.native(dirname(path));
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const exclusive = 2;
    const tryOnly = 4;
    if (flock(fd, exclusive | (nonBlocking ? tryOnly : 0)) !== 0) {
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
