import type { Database } from "bun:sqlite";
import type { EventRecord, TaskRecord } from "../base/types";

/** Return all task rows in CLI display order, preserving the raw historical shape. */
export function tasksByUpdate(db: Database) {
  return db.query<TaskRecord, []>("SELECT * FROM tasks ORDER BY updated_at DESC,task_id").all();
}

/** Return task rows created at or after the statistics cutoff. */
export function tasksCreatedSince(db: Database, since: string) {
  return db.query<TaskRecord, [string]>("SELECT * FROM tasks WHERE created_at>=?").all(since);
}

/** Return evidence actors and payloads recorded at or after the statistics cutoff. */
export function evidenceCapturedSince(db: Database, since: string) {
  return db
    .query<Pick<EventRecord, "actor" | "payload_json">, [string]>(
      "SELECT actor,payload_json FROM events WHERE ts>=? AND event_type='EVIDENCE_CAPTURED'",
    )
    .all(since);
}

/** Return the latest 50 tool verification events, with filtering before the receipt window. */
export function recentToolVerificationEvents(db: Database) {
  return db
    .query<{ repo: string; payload_json: string }, []>(
      `SELECT repo, payload_json FROM events WHERE event_type='EVIDENCE_CAPTURED'
    AND actor='tool' AND repo IS NOT NULL AND json_valid(payload_json)
    AND json_extract(payload_json,'$.source')='tool' AND json_extract(payload_json,'$.kind')='verify'
    ORDER BY id DESC LIMIT 50`,
    )
    .all();
}

/** Test whether a hash appears in the task's event history. */
export function hasEventHash(db: Database, taskId: string, hash: string): boolean {
  return !!db.query("SELECT 1 FROM events WHERE task_id=? AND entry_hash=?").get(taskId, hash);
}
