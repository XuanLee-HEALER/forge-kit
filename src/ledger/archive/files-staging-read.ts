import type { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { auditChild, checkAuditDirectory, pruneDirectoryName, requireAuditTask } from "./files-path-read";

const creationHash = /^[0-9a-f]{64}$/;

export interface StagedAudit {
  task: string;
  hash: string;
  path: string;
  root: string;
}

/** Resolve a task archive owner from the first creation event, or null if unconfirmed. */
export function auditOwner(db: Database, task: string): string | null {
  const row = db
    .query<{ entry_hash: string }, [string]>(
      "SELECT e.entry_hash FROM tasks t JOIN events e USING (task_id) WHERE t.task_id=? AND e.event_type='TASK_OPENED' ORDER BY e.seq LIMIT 1",
    )
    .get(task);
  return row && creationHash.test(row.entry_hash) ? row.entry_hash : null;
}

/** Resolve the staging path for a validated task and owner, allowing the writer to prepare directories. */
export function stagePath(
  root: string,
  task: string,
  hash: string,
  readOnly = false,
  directory: (path: string, mode: true | "read") => string | null = checkAuditDirectory,
): StagedAudit | null {
  requireAuditTask(task);
  if (!creationHash.test(hash)) throw new Error("Invalid audit owner");
  const mode = readOnly ? "read" : true;
  const staging = directory(auditChild(root, pruneDirectoryName), mode);
  const dir = staging && directory(auditChild(staging, task), mode);
  return dir ? { task, hash, path: auditChild(dir, hash), root } : null;
}

/** Return an existing staged archive after checking each component. */
export function findStagedAudit(
  root: string,
  task: string,
  hash: string,
  readOnly = false,
): StagedAudit | null {
  const staged = stagePath(root, task, hash, readOnly);
  return staged && checkAuditDirectory(staged.path, readOnly ? "read" : true) ? staged : null;
}

/** List staged batches in directory order, counting invalid owners and paths. */
export function listStagedAudits(root: string, readOnly = false): { entries: StagedAudit[]; unsafe: number } {
  const entries: StagedAudit[] = [];
  let unsafe = 0;
  const mode = readOnly ? "read" : true;
  const staging = checkAuditDirectory(auditChild(root, pruneDirectoryName), mode);
  for (const task of staging ? readdirSync(staging).sort() : []) {
    try {
      requireAuditTask(task);
      const dir = checkAuditDirectory(auditChild(staging!, task), mode);
      if (!dir) continue;
      for (const hash of readdirSync(dir).sort()) {
        try {
          const staged = findStagedAudit(root, task, hash, readOnly);
          if (staged) entries.push(staged);
        } catch {
          unsafe++;
        }
      }
    } catch {
      unsafe++;
    }
  }
  return { entries, unsafe };
}
