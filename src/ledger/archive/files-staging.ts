import type { Database } from "bun:sqlite";
import { readdirSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  auditChild,
  auditDirectory,
  inspectBatch,
  recoverBackup,
  removeBatch,
  requireAuditTask,
} from "./files-path";
import { auditOwner, findStagedAudit, stagePath, type StagedAudit } from "./files-staging-read";

export { auditOwner, findStagedAudit, listStagedAudits, type StagedAudit } from "./files-staging-read";

function removeEmptyStage(staged: StagedAudit): void {
  const parent = dirname(staged.path);
  if (auditDirectory(parent, true) && !readdirSync(parent).length) rmdirSync(parent);
  const staging = dirname(parent);
  if (auditDirectory(staging, true) && !readdirSync(staging).length) rmdirSync(staging);
}

export function restoreStagedAudit(staged: StagedAudit): void {
  if (!inspectBatch(staged.path)) return;
  if (inspectBatch(auditChild(staged.root, staged.task))) {
    throw new Error("Audit prune recovery refused to overwrite a visible archive");
  }
  renameSync(staged.path, join(staged.root, staged.task));
  removeEmptyStage(staged);
}

export function reclaimStagedAudit(staged: StagedAudit): void {
  removeBatch(staged.path);
  removeEmptyStage(staged);
}

export function restoreOwnedAudit(db: Database, root: string, task: string): void {
  const hash = auditOwner(db, task);
  const staged = hash && findStagedAudit(root, task, hash);
  if (staged) restoreStagedAudit(staged);
  recoverBackup(root, task);
}

export function stageTaskAudit(db: Database, root: string, task: string): StagedAudit | null {
  requireAuditTask(task);
  restoreOwnedAudit(db, root, task);
  const visible = auditChild(root, task);
  if (!inspectBatch(visible)) return null;
  const hash = auditOwner(db, task);
  if (!hash) throw new Error("Cannot confirm the audit owner from the creation event");
  const staged = stagePath(root, task, hash, false, (path, mode) => auditDirectory(path, mode, true))!;
  if (inspectBatch(staged.path)) throw new Error("Audit prune staging already exists");
  renameSync(visible, staged.path);
  return staged;
}
