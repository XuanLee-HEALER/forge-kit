import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { lockFileDescriptor } from "../ledger/base/publication-lock";
import { samePhysicalFile } from "../shared/fs-safe";

/** Resolve the private data directory, creating only when requested. Reject unsafe existing paths. */
export function privateDataDir(create: boolean): string | null {
  const dir = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "forge-kit");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || stat.uid !== process.getuid?.())
    throw new Error("Unsafe Rex data directory");
  return dir;
}

function verifyPrivateFile(fd: number, path: string): void {
  const opened = fstatSync(fd);
  const visible = lstatSync(path);
  if (
    !opened.isFile() ||
    !samePhysicalFile(opened, visible) ||
    (opened.mode & 0o7777) !== 0o600 ||
    opened.uid !== process.getuid?.() ||
    opened.nlink !== 1
  )
    throw new Error("Unsafe Rex data file");
}

type BoundDirectory = { open(name: string, flags: number, mode?: number): number | undefined };

/** Read a private regular file, distinguishing absence from unsafe or unreadable data. */
export function readPrivateFile(path: string, directory?: BoundDirectory): string | null {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  if (!directory && !lstatSync(path, { throwIfNoEntry: false })) return null;
  const fd = directory ? directory.open(basename(path), flags) : openSync(path, flags);
  if (fd === undefined) return null;
  try {
    verifyPrivateFile(fd, path);
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

/** Serialize writers on a stable file with a bounded lock wait. */
export function withPrivateLock<T>(
  path: string,
  operation: () => T,
  timeout = 1000,
  directory?: BoundDirectory,
): T {
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const deadline = Date.now() + timeout;
  let fd = directory ? directory.open(basename(path), flags, 0o600) : openSync(path, flags, 0o600);
  // A competing openat(O_CREAT) can transiently observe ENOENT during creation.
  while (fd === undefined && directory && Date.now() < deadline) {
    Bun.sleepSync(10);
    fd = directory.open(basename(path), flags, 0o600);
  }
  if (fd === undefined) throw new Error("Rex data lock unavailable");
  try {
    verifyPrivateFile(fd, path);
    for (;;) {
      const acquired = lockFileDescriptor(fd, true);
      if (acquired) break;
      if (acquired === null || Date.now() >= deadline) throw new Error("Rex data lock unavailable");
      Bun.sleepSync(10);
    }
    verifyPrivateFile(fd, path);
    return operation();
  } finally {
    closeSync(fd);
  }
}
