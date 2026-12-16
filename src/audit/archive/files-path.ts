import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { auditChild, auditFile, auditStat, backupName, checkAuditDirectory } from "./files-path-read";
export {
  auditChild,
  auditFile,
  auditStat,
  backupName,
  pruneDirectoryName,
  readPrivateFile,
  requireAuditTask,
  tempPrefix,
  validAuditTask,
} from "./files-path-read";

export function auditDirectory(path: string, privateMode: boolean | "read", create = false): string | null {
  let entry = auditStat(path);
  if (!entry && create) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    entry = auditStat(path);
  }
  return entry ? checkAuditDirectory(path, privateMode, entry) : null;
}

export function auditRoot(root: string, create = false, readOnly = false): string | null {
  if (!auditDirectory(root, false)) return null;
  const workbench = auditDirectory(auditChild(root, ".workbench"), false, create);
  return workbench && auditDirectory(auditChild(workbench, "audit"), readOnly ? "read" : true, create);
}

export function writePrivateFile(path: string, content: string): void {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if ((fstatSync(fd).mode & 0o7777) !== 0o600)
      throw new Error("Cannot set private archive file permissions");
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

// Audit batches are flat. Refuse unexpected nested entries and links before moving or removing a batch.
export function inspectBatch(path: string): boolean {
  if (!auditDirectory(path, true)) return false;
  for (const name of readdirSync(path)) auditFile(join(path, name));
  return true;
}

export function removeBatch(path: string): void {
  if (inspectBatch(path)) rmSync(path, { recursive: true });
}

export function recoverBackup(root: string, task: string): void {
  const backup = auditChild(root, backupName(task));
  if (!inspectBatch(backup)) return;
  const visible = auditChild(root, task);
  if (!inspectBatch(visible)) {
    renameSync(backup, visible);
    return;
  }
  if (!auditFile(join(visible, "summary.json")) || !auditFile(join(visible, "summary.md"))) {
    throw new Error("Archive backup recovery could not replace an incomplete directory");
  }
  removeBatch(backup);
}
