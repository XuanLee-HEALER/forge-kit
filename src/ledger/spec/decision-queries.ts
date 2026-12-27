import type { Database } from "bun:sqlite";
import type { EventRecord } from "../base/types";

/**
 * Read task decisions in event sequence order. Skip malformed payloads and decisions
 * whose sequence number is recorded as superseded.
 */
export function getActiveDecisions(db: Database, task_id: string) {
  const rows = db
    .query<Pick<EventRecord, "seq" | "event_type" | "payload_json">, [string]>(
      `SELECT seq, event_type, payload_json FROM events
       WHERE task_id = ? AND event_type IN ('DECISION_LOCKED','DECISION_SUPERSEDED','DECISION_RECORDED')
       ORDER BY seq ASC`,
    )
    .all(task_id);
  const superseded = new Set<number>();
  const decisions: Array<{ seq: number; event_type: string; key: unknown; summary: unknown }> = [];
  for (const { seq, event_type, payload_json } of rows) {
    try {
      const payload = JSON.parse(payload_json) as {
        key?: unknown;
        summary?: unknown;
        supersedes_seq?: unknown;
        phase_invalidation_only?: unknown;
      };
      if (typeof payload.supersedes_seq === "number") superseded.add(payload.supersedes_seq);
      if (event_type === "DECISION_SUPERSEDED" && payload.phase_invalidation_only === true) continue;
      decisions.push({ seq, event_type, key: payload.key, summary: payload.summary });
    } catch {
      // Ignore malformed payloads.
    }
  }
  return decisions.filter((decision) => !superseded.has(decision.seq));
}
