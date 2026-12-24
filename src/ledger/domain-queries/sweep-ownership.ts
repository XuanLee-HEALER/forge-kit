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
