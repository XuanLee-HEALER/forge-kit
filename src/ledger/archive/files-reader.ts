import type { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ledgerDbPath } from "../base/types";
import {
  auditChild,
  auditFile,
  backupName,
  checkAuditDirectory,
  pruneDirectoryName,
  readPrivateFile,
  requireAuditTask,
  validAuditTask,
} from "./files-path-read";
import { auditOwner, findStagedAudit, listStagedAudits } from "./files-staging-read";

/** Resolve an existing audit directory without creating missing components. */
function readAuditRoot(root: string): string | null {
  if (!checkAuditDirectory(root, false)) return null;
  const workbench = checkAuditDirectory(auditChild(root, ".workbench"), false);
  return workbench && checkAuditDirectory(auditChild(workbench, "audit"), "read");
}

/** Read the batch summary from a checked directory, returning null if either is absent. */
function readBatchSummary(root: string, name: string): string | null {
  const batch = checkAuditDirectory(auditChild(root, name), "read");
  return batch && readPrivateFile(auditChild(batch, "summary.json"));
}

/** Open an existing audit owner database after validating its path and sidecars. */
export function readAuditDatabase(root: string): Database | null {
  if (!checkAuditDirectory(root, false)) return null;
  const path = ledgerDbPath(root);
  const workbench = checkAuditDirectory(auditChild(root, ".workbench"), false);
  const dir = workbench && checkAuditDirectory(auditChild(workbench, "ledger"), false);
  if (!dir || !auditFile(auditChild(dir, "ledger.sqlite"), false)) return null;
  for (const name of ["ledger.sqlite-wal", "ledger.sqlite-shm"]) auditFile(auditChild(dir, name), false);
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  return new Database(path, { readonly: true });
}

/** Read a summary, returning undefined for an absent archive and throwing on read failure. */
export function readAuditSummaryValue(root: string, task: string): unknown {
  requireAuditTask(task);
  try {
    const dir = readAuditRoot(root);
    if (!dir) return undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const visible = readBatchSummary(dir, task);
        if (visible !== null) return JSON.parse(visible);
        const backup = readBatchSummary(dir, backupName(task));
        if (backup !== null) return JSON.parse(backup);
        const staging = checkAuditDirectory(auditChild(dir, pruneDirectoryName), "read");
        const db = staging && readAuditDatabase(root);
        if (db) {
          try {
            const owner = auditOwner(db, task);
            const staged = owner && findStagedAudit(dir, task, owner, true);
            if (staged) {
              const content = readPrivateFile(auditChild(staged.path, "summary.json"));
              if (content !== null && auditOwner(db, task) === owner) return JSON.parse(content);
            }
          } finally {
            db.close();
          }
        }
        const retried = readBatchSummary(dir, task);
        if (retried !== null) return JSON.parse(retried);
        if (attempt === 2) return undefined;
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
    return undefined;
  } catch {
    throw new Error("Audit summary is unsafe, unreadable, or corrupt");
  }
}

/** Read a summary with the historical null return for absent archives. */
export function readAuditSummary(root: string, task: string): unknown {
  return readAuditSummaryValue(root, task) ?? null;
}

/** Inventory visible, backed-up and still-owned staged task archives, sorted by task ID. */
export function listAuditTasks(root: string): string[] {
  try {
    const dir = readAuditRoot(root);
    if (!dir) return [];
    const tasks = new Set<string>();
    const prefix = backupName("");
    for (const entry of readdirSync(dir)) {
      if (validAuditTask(entry)) tasks.add(entry);
      else if (entry.startsWith(prefix) && validAuditTask(entry.slice(prefix.length)))
        tasks.add(entry.slice(prefix.length));
    }
    const staging = checkAuditDirectory(auditChild(dir, pruneDirectoryName), "read");
    const db = staging && readAuditDatabase(root);
    if (db) {
      try {
        for (const entry of listStagedAudits(dir, true).entries) {
          if (auditOwner(db, entry.task) === entry.hash) tasks.add(entry.task);
        }
      } finally {
        db.close();
      }
    }
    return [...tasks].sort();
  } catch {
    throw new Error("Audit inventory is unsafe or unreadable");
  }
}

/** Read each visible session archive once, without staging lookups or opening a ledger. */
export function readVisibleAuditSummaries(root: string): { task: string; summary: unknown }[] {
  const dir = readAuditRoot(root);
  if (!dir) return [];
  const result: { task: string; summary: unknown }[] = [];
  for (const task of readdirSync(dir)) {
    if (!validAuditTask(task)) continue;
    try {
      // The task name comes directly from the single directory inventory above.
      const batch = checkAuditDirectory(join(dir, task), "read");
      const content = batch && readPrivateFile(auditChild(batch, "summary.json"));
      if (content !== null) result.push({ task, summary: JSON.parse(content) });
    } catch {
      // Unreadable or malformed individual archives are missing associations.
    }
  }
  return result;
}
