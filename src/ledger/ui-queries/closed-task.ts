import type { Database } from "bun:sqlite";
import type { EventRecord, TaskRepoRecord } from "../base/types";

type CloseEvent = Pick<EventRecord, "task_id" | "seq" | "ts" | "payload_json">;
type Repo = Pick<TaskRepoRecord, "repo" | "branch">;

/** Latest close event of each retained closed task, optionally limited to one task. */
export function readLatestCloseEvents(db: Database, taskId?: string) {
  return db
    .query<CloseEvent, string[]>(
      `SELECT task_id, seq, ts, payload_json FROM events WHERE (task_id, seq) IN (
        SELECT task_id, (SELECT MAX(seq) FROM events WHERE task_id=tasks.task_id AND event_type='TASK_CLOSED')
        FROM tasks WHERE status='CLOSED'${taskId === undefined ? "" : " AND task_id=?"}
      )`,
    )
    .all(...(taskId === undefined ? [] : [taskId]));
}

/** Raw historical attachment rows in original attachment order. */
export function readRawClosedRepos(db: Database, taskId: string) {
  return db
    .query<Repo, [string]>("SELECT repo, branch FROM task_repos WHERE task_id=? ORDER BY attached_at,rowid")
    .all(taskId);
}

/** Read the frozen metadata and subsequent amendments strictly before the captured close. */
export function readClosedSpecEvents(db: Database, taskId: string, closeSeq: number, freeze: number) {
  return db
    .query<Pick<EventRecord, "id" | "seq" | "event_type" | "payload_json">, [string, number, number, number]>(
      `SELECT id, seq, event_type, payload_json FROM events
         WHERE task_id=? AND seq<? AND (
           (seq=? AND event_type='SPEC_FROZEN') OR
           (seq>? AND event_type IN ('SPEC_AMENDED', 'CHILD_ABSORBED'))
         ) ORDER BY seq`,
    )
    .all(taskId, closeSeq, freeze, freeze);
}
