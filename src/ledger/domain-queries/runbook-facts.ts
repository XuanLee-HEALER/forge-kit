import type { Database } from "bun:sqlite";
import type { RunbookRecord } from "../base/types";

/** Read one registration eagerly or scan all registrations lazily. */
export function runbookRegistrationRows(db: Database, runbookId?: string) {
  return runbookId
    ? db.query<RunbookRecord, [string]>("SELECT * FROM runbooks WHERE runbook_id = ?").all(runbookId)
    : db.query<RunbookRecord, []>("SELECT * FROM runbooks").iterate();
}

/** Return the envelope linked to this exact runbook, if registered. */
export function runbookEnvelopeBinding(db: Database, id: string) {
  return db
    .query<{ envelope_id: string }, [string]>(
      "SELECT envelope_id FROM exact_ship_envelopes WHERE runbook_id=?",
    )
    .get(id);
}

/** Test whether this envelope awaits human approval. */
export function pendingEnvelope(db: Database, id: string) {
  return !!db.query("SELECT 1 FROM fast_track_envelopes WHERE envelope_id=? AND status='PENDING'").get(id);
}
