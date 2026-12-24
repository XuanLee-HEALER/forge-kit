import type { Database } from "bun:sqlite";
import { canonicalRepoPath } from "../../workbench/config";
import type {
  EventRecord,
  LedgerReader,
  TaskBlockerRecord,
  TaskReadAccess,
  TaskRecord,
  TaskRepoRecord,
} from "./types";

export interface TaskQueryReader extends TaskReadAccess {
  getTaskBlockers(task_id: string): TaskBlockerRecord[];
}

/** Find open owners of a canonical repository branch, newest update first. */
export function findOpenTasksByRepoBranch(db: Database, repo: string, branch: string): TaskRecord[] {
  return db
    .query(
      `SELECT DISTINCT t.* FROM tasks t
       INNER JOIN task_repos tr ON t.task_id = tr.task_id
       WHERE canonical_repo(tr.repo) = canonical_repo(?) AND tr.branch = ? AND t.status = 'OPEN'
       ORDER BY t.updated_at DESC`,
    )
    .all(repo, branch) as TaskRecord[];
}

/** Find open owners of any supplied commit. An empty set makes no query. */
export function findOpenTasksByRepoCommits(db: Database, repo: string, shas: string[]): TaskRecord[] {
  if (shas.length === 0) return [];
  const placeholders = shas.map(() => "?").join(",");
  return db
    .query(
      `SELECT DISTINCT t.* FROM tasks t
       INNER JOIN task_repos tr ON t.task_id = tr.task_id
       WHERE canonical_repo(tr.repo) = canonical_repo(?) AND tr.head_sha IN (${placeholders}) AND t.status = 'OPEN'
       ORDER BY t.updated_at DESC`,
    )
    .all(repo, ...shas) as TaskRecord[];
}

/** Read one task and supply a null parent for legacy v6 rows. */
export function getTask(db: Database, task_id: string): TaskRecord | null {
  const row = db.query<TaskRecord, [string]>("SELECT * FROM tasks WHERE task_id = ?").get(task_id);
  // Read-only v6 snapshots predate parent links.
  if (row) row.parent_task_id ??= null;
  return row;
}

/** Read attachments in attachment order, folding legacy aliases and rejecting conflicting baselines. */
export function getTaskRepos(
  ledger: Pick<LedgerReader, "db" | "workbenchRoot">,
  task_id: string,
): TaskRepoRecord[] {
  const rows = ledger.db
    .query<TaskRepoRecord, [string]>("SELECT * FROM task_repos WHERE task_id=? ORDER BY attached_at,rowid")
    .all(task_id);
  const unique = new Map<string, TaskRepoRecord>();
  for (const row of rows) {
    row.repo = canonicalRepoPath(ledger.workbenchRoot, row.repo);
    const key = JSON.stringify([row.repo, row.branch]),
      prior = unique.get(key);
    if (!prior) unique.set(key, row);
    else {
      if (prior.base_sha && row.base_sha && prior.base_sha !== row.base_sha)
        throw new Error("Conflicting legacy attachment baselines for " + row.repo + ":" + row.branch);
      prior.base_sha ??= row.base_sha;
      prior.head_sha = row.head_sha ?? prior.head_sha;
      prior.worktree = row.worktree ?? prior.worktree;
    }
  }
  return [...unique.values()];
}

/** Read blockers in opening order, including resolved records. */
export function getTaskBlockers(db: Database, task_id: string): TaskBlockerRecord[] {
  return db
    .query("SELECT * FROM task_blockers WHERE task_id = ? ORDER BY opened_at ASC")
    .all(task_id) as TaskBlockerRecord[];
}

/** Read the complete task event sequence in chain order. */
export function getTaskEvents(db: Database, task_id: string): EventRecord[] {
  return db.query("SELECT * FROM events WHERE task_id = ? ORDER BY seq ASC").all(task_id) as EventRecord[];
}

/** Read open tasks in descending update order. */
export function listOpenTasks(db: Database): TaskRecord[] {
  return db.query("SELECT * FROM tasks WHERE status = 'OPEN' ORDER BY updated_at DESC").all() as TaskRecord[];
}
