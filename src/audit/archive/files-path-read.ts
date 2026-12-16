import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { withBoundRegularFile } from "../../shared/fs-safe";

const internal = ".forge-";
export const pruneDirectoryName = internal + "prune";
/** Name the internal backup for a task batch. */
export const backupName = (task: string) => internal + "previous-" + task;
export const tempPrefix = internal + "part-";

/** Check whether a name can identify a task batch without colliding with internal paths. */
export function validAuditTask(task: string): boolean {
  return /^[a-zA-Z0-9._-]{3,80}$/.test(task) && !/^\.forge-(?:prune$|previous-|part-)/i.test(task);
}

/** Reject names outside the audit task ID contract. */
export function requireAuditTask(task: string): void {
  if (!validAuditTask(task)) throw new Error("Invalid audit task ID");
}

/** Inspect the path itself, returning undefined if absent. */
export function auditStat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

/** Bind an existing child to its exact name, including on case-insensitive filesystems. */
export function auditChild(parent: string, name: string): string {
  const path = join(parent, name);
  if (auditStat(path) && !readdirSync(parent).includes(name)) {
    throw new Error("Archive path does not match its owner");
  }
  return path;
}

/** Return a directory with the required permissions, or null for a missing path. */
export function checkAuditDirectory(
  path: string,
  privateMode: boolean | "read",
  entry = auditStat(path),
): string | null {
  if (!entry) return null;
  const mode = entry.mode & 0o7777;
  const validMode = privateMode
    ? mode === 0o700 || (privateMode === "read" && mode === 0o500)
    : !!(mode & 0o100);
  if (!entry.isDirectory() || !validMode) {
    throw new Error("Unsafe or inaccessible archive directory");
  }
  return path;
}

function privateFileMode(mode: number, readOnly = false) {
  return (mode & 0o7777) === 0o600 || (readOnly && (mode & 0o7777) === 0o400);
}

/** Accept only a singly linked regular file with the requested permissions. */
export function auditFile(path: string, privateMode: boolean | "read" = true) {
  const entry = auditStat(path);
  if (!entry) return null;
  if (
    !entry.isFile() ||
    entry.nlink !== 1 ||
    (privateMode ? !privateFileMode(entry.mode, privateMode === "read") : (entry.mode & 0o7422) !== 0o400)
  ) {
    throw new Error("Unsafe or inaccessible archive file");
  }
  return entry;
}

/**
 * Read an archive file at a caller-validated path as strict UTF-8, or return null for a missing entry.
 * Require a singly linked regular file with mode 0600 or 0400 and bind the open descriptor
 * to the inspected identity. Unsafe attributes, identity changes, invalid UTF-8 and I/O errors throw.
 */
export function readPrivateFile(path: string): string | null {
  const entry = auditFile(path, "read");
  if (!entry) return null;
  return withBoundRegularFile(
    path,
    entry,
    (fd, opened) => {
      if (opened.nlink !== 1 || !privateFileMode(opened.mode, true))
        throw new Error("Archive file changed during read");
      return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
    },
    "Archive file changed during read",
  );
}
