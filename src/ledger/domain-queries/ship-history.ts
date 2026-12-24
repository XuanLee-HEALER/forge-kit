import type { Database } from "bun:sqlite";

/** Return the latest event with a recorded readiness witness of the requested kind. */
export function latestShipWitness(
  db: Database,
  task: string,
  id: string,
  field: "evidence_advancements" | "evidence_sources" | "review_waivers",
) {
  return db
    .query<{ payload_json: string }, [string, string, string]>(
      `SELECT payload_json FROM events
         WHERE task_id=? AND event_type IN ('FAST_TRACK_REDEEMED','SHIP_ACTION_CONFIRMED','FAST_TRACK_DEGRADED')
           AND json_valid(payload_json) AND json_extract(payload_json,'$.envelope_id')=?
           AND json_type(payload_json,?)='array' ORDER BY seq DESC LIMIT 1`,
    )
    .get(task, id, "$." + field);
}

/** Test whether a frozen scope preparation event exists for the envelope. */
export function hasFrozenScopePreparation(db: Database, task: string, id: string): boolean {
  return !!db
    .query(
      "SELECT 1 FROM events WHERE task_id=? AND event_type='FAST_TRACK_PREPARED' AND json_extract(payload_json,'$.envelope_id')=? AND json_extract(payload_json,'$.mode')='frozen-scope-v1'",
    )
    .get(task, id);
}

/** Test whether an action already has persisted submission intent within the caller's transaction. */
export function hasShipSubmissionIntent(db: Database, task: string, id: string, index: number): boolean {
  return !!db
    .query(
      "SELECT 1 FROM events WHERE task_id=? AND event_type='SHIP_STAGE_SUBMISSION_INTENT' AND json_extract(payload_json,'$.envelope_id')=? AND json_extract(payload_json,'$.index')=? LIMIT 1",
    )
    .get(task, id, index);
}
