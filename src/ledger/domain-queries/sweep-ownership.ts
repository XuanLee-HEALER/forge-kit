import type { Database } from "bun:sqlite";
import type { TaskRecord } from "../base/types";

export const SWEEP_MERGE_OBSERVED = "SWEEP_MERGE_OBSERVED";

/** Return the latest tool-authored merge evidence at the recorded attachment head. */
export function latestSweepMergeObservation(
  db: Database,
  task: string,
  repo: string,
  branch: string,
  head: string,
  attachedAt: string,
) {
  return db
    .query<{ payload_json: string }, [string, string, string, string, string]>(
      `SELECT payload_json FROM events
       WHERE task_id = ? AND canonical_repo(repo) = ? AND branch = ? AND sha = ? AND ts >= ?
         AND actor = 'tool'
         AND (event_type = '${SWEEP_MERGE_OBSERVED}' OR (
           event_type = 'EVIDENCE_CAPTURED'
           AND json_extract(payload_json, '$.kind') = 'pr'
           AND json_extract(payload_json, '$.source') = 'tool'
         ))
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(task, repo, branch, head, attachedAt);
}

/** Return task ownership rows for every status managed by Git sweeping. */
export function sweepManagedTasks(db: Database) {
  return db
    .query<Pick<TaskRecord, "task_id" | "status">, []>(
      "SELECT task_id, status FROM tasks WHERE status IN ('OPEN','HANDED_OFF','CLOSED')",
    )
    .all();
}

/** Read registered exact push destinations, including historical ledgers without runbooks. */
export function sweepExactDestinations(db: Database) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runbooks'").get()) return [];
  return db
    .query<{ repo: string; ref: string }, []>(
      `SELECT DISTINCT json_extract(action.value,'$.repo') AS repo, json_extract(action.value,'$.ref') AS ref
         FROM runbooks, json_each(actions_json,'$.exact.actions') AS action
         WHERE json_extract(action.value,'$.remote')='origin' AND json_extract(action.value,'$.ref') LIKE 'refs/heads/%'`,
    )
    .all();
}
