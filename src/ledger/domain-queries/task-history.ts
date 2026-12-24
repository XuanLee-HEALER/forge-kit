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

/** Test whether a hash appears in the task's event history. */
export function hasEventHash(db: Database, taskId: string, hash: string): boolean {
  return !!db.query("SELECT 1 FROM events WHERE task_id=? AND entry_hash=?").get(taskId, hash);
}
