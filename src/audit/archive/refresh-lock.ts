import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { lockFileDescriptor } from "../../ledger/base/publication-lock";
import { ledgerDbPath } from "../../ledger/base/types";
import { auditChild, auditDirectory, auditFile } from "../../ledger/archive/files-path";

/** Hold the same private lock inode through the entire background attempt. */
export function withAuditRefreshLock(root: string, task: string, refresh: (canonical: string) => void) {
  const canonical = realpathSync.native(root);
  if (!auditDirectory(root, false)) return;
  const workbench = auditDirectory(auditChild(canonical, ".workbench"), false);
  if (!workbench) return;
  const ledger = auditDirectory(dirname(ledgerDbPath(canonical)), false);
  if (!ledger) return;
  const directory = auditDirectory(auditChild(ledger, ".audit-refresh-locks"), true, true);
  if (!directory) return;
  const owner = process.getuid?.();
  const inspected = lstatSync(directory);
  if (inspected.uid !== owner) return;
  const path = auditChild(directory, task);
  const fd = openSync(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const opened = fstatSync(fd);
    const visible = auditFile(path);
    const parent = lstatSync(directory);
    if (
      !visible ||
      opened.uid !== owner ||
      opened.dev !== visible.dev ||
      opened.ino !== visible.ino ||
      parent.dev !== inspected.dev ||
      parent.ino !== inspected.ino ||
      !lockFileDescriptor(fd, true)
    )
      return;
    refresh(canonical);
  } finally {
    closeSync(fd);
  }
}
