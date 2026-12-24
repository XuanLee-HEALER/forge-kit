import type { SpecConfirmedPayload, TaskReadAccess } from "../base/types";

/** Keep pre-gate task openings on their original freeze policy. */
export function specConfirmGateEnabled(ledger: TaskReadAccess, taskId: string): boolean {
  const opened = ledger.db
    .query<{ payload_json: string }, [string]>(
      "SELECT payload_json FROM events WHERE task_id=? AND event_type='TASK_OPENED' ORDER BY seq LIMIT 1",
    )
    .get(taskId);
  return !!opened && JSON.parse(opened.payload_json)?.spec_confirm_gate === true;
}

/** Read the newest human receipt, refusing invalid data instead of falling back to older approvals. */
export function latestSpecConfirmation(ledger: TaskReadAccess, taskId: string, throughSeq?: number) {
  const row = ledger.db
    .query<{ seq: number; session_id: string | null; payload_json: string }, [string, number | null]>(
      "SELECT seq, session_id, payload_json FROM events WHERE task_id=? AND event_type='SPEC_CONFIRMED' AND actor='human' AND seq <= COALESCE(?, seq) ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId, throughSeq ?? null);
  if (!row?.session_id?.trim()) return null;
  try {
    const payload = JSON.parse(row.payload_json) as SpecConfirmedPayload | null;
    if (
      payload?.doc_key === "ssot" &&
      typeof payload.spec_dir === "string" &&
      typeof payload.doc_path === "string" &&
      typeof payload.doc_sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(payload.doc_sha256)
    ) {
      return { seq: row.seq, payload };
    }
  } catch {
    // A malformed receipt cannot authorize a freeze.
  }
  return null;
}
