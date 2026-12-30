import type { Database } from "bun:sqlite";
import type { EventRecord, TaskRecord } from "../base/types";
export const waiverEventTypes = [
  "BASELINE_WAIVER_CREATED",
  "BASELINE_WAIVER_APPROVED",
  "BASELINE_WAIVER_REVOKED",
] as const;

export const evidenceHistoryEventTypes = [
  "TASK_OPENED",
  "TASK_REOPENED",
  "TASK_RETARGETED",
  "ENDPOINT_UPDATED",
  "SPEC_FROZEN",
  "SPEC_AMENDED",
  "REPO_ATTACHED",
  "REPO_DETACHED",
  "EVIDENCE_CAPTURED",
  ...waiverEventTypes,
] as const;

export const milestoneTypes = [
  "TASK_OPENED",
  "TASK_REOPENED",
  "TASK_CLOSED",
  "TASK_CANCELLED",
  "TASK_ABANDONED",
  "TASK_RESUMED",
  "TASK_RETARGETED",
  "SPEC_CONFIRMED",
  "SPEC_FROZEN",
  "SPEC_AMENDED",
  "BLOCKER_OPENED",
  "BLOCKER_CLOSED",
  "HANDOFF_RECORDED",
  "PHASE_STARTED",
  "PHASE_CHECKPOINTED",
  "PHASE_PIVOTED",
  "EVIDENCE_CAPTURED",
  "SHIP_PLAN_BOUND",
  "FAST_TRACK_PREPARED",
  "FAST_TRACK_APPROVED",
  "FAST_TRACK_REVOKED",
  "BASELINE_WAIVER_APPROVED",
  "BASELINE_WAIVER_REVOKED",
  "RISK_WAIVER_APPROVED",
  "RISK_WAIVER_REVOKED",
  "REPO_ATTACHED",
  "REPO_DETACHED",
  "ENDPOINT_UPDATED",
] as const;

export type HistoricalEvent = Pick<
  EventRecord,
  "task_id" | "seq" | "actor" | "ts" | "repo" | "branch" | "sha" | "event_type" | "payload_json"
>;

/** Stream selected historical evidence, grouped by task and ordered by sequence. */
export function readEvidenceHistoryEvents(db: Database, taskId?: string) {
  return db
    .query<HistoricalEvent, string[]>(
      `SELECT task_id, seq, actor, ts, repo, branch, sha, event_type, payload_json FROM events
     WHERE event_type IN (${evidenceHistoryEventTypes.map((type) => "'" + type + "'").join(",")})
     ${taskId === undefined ? "" : "AND task_id=?"} ORDER BY task_id, seq`,
    )
    .iterate(...(taskId === undefined ? [] : [taskId]));
}

/** Read recorded repository labels for historical diagnostic redaction without checkout probes. */
export function readHistoryRepositoryLabels(db: Database, taskId: string) {
  return db
    .query<{ repo: string }, [string]>(
      "SELECT DISTINCT repo FROM events WHERE task_id=? AND repo IS NOT NULL",
    )
    .all(taskId);
}

/** Read raw tasks in cockpit order, including legacy rows without a parent column. */
export function readOverviewTasks(db: Database) {
  return db.query<TaskRecord, []>("SELECT * FROM tasks ORDER BY updated_at DESC, task_id").all();
}

/** Read one task's milestone history in event sequence. */
export function readMilestones(db: Database, taskId: string) {
  return db
    .query<EventRecord, [string]>(
      `SELECT * FROM events WHERE task_id=? AND event_type IN (
      ${milestoneTypes.map((type) => "'" + type + "'").join(",")}
    ) ORDER BY seq ASC`,
    )
    .all(taskId);
}

/** Read one task's advancement and delivery events in sequence. */
export function readAdvancementEvents(db: Database, taskId: string) {
  return db
    .query<EventRecord, [string]>(
      `SELECT * FROM events WHERE task_id=? AND event_type IN
     ('EVIDENCE_ADVANCED','SHIP_ACTION_CONFIRMED','FAST_TRACK_REDEEMED','FAST_TRACK_DEGRADED') ORDER BY seq`,
    )
    .all(taskId);
}

/** Read an event's raw payload at the exact sequence, or null if absent. */
export function readEventPayload(db: Database, taskId: string, seq: number) {
  return db
    .query<{ payload_json: string }, [string, number]>(
      "SELECT payload_json FROM events WHERE task_id=? AND seq=?",
    )
    .get(taskId, seq);
}

/** Count open and handed-off tasks for the instance summary. */
export function activeTaskCount(db: Database) {
  return db
    .query<{ total: number }, []>("SELECT COUNT(*) AS total FROM tasks WHERE status IN ('OPEN','HANDED_OFF')")
    .get()!.total;
}
