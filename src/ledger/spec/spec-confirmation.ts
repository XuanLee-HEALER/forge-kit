import type { SpecConfirmedPayload, TaskReadAccess, TaskSpecState } from "../base/types";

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

/** Find the latest relevant amendment and the last explicitly bound directory in the open round. */
export function specReconfirmationTarget(ledger: TaskReadAccess, taskId: string, spec: TaskSpecState) {
  if (spec.freeze_seq === null || !spec.spec_dir || !spec.files?.ssot) return null;
  const freezeSeq = spec.freeze_seq;
  const amendments = ledger.db
    .query<{ seq: number; spec_dir: string | null }, [string, string]>(
      `SELECT seq, json_extract(payload_json, '$.spec_dir') AS spec_dir FROM events
        WHERE task_id=? AND event_type='SPEC_AMENDED'
          AND seq > (SELECT MIN(seq) FROM events WHERE task_id=? AND event_type='SPEC_FROZEN')
          AND json_extract(payload_json, '$.scope') IN ('requirement', 'invariant')
          AND json_type(payload_json, '$.reason')='text'
          AND trim(json_extract(payload_json, '$.reason')) <> ''
        ORDER BY seq DESC`,
    )
    .all(taskId, taskId);
  const latest = amendments[0];
  if (!latest) return null;
  const pending = latest.seq > freezeSeq;
  const explicitDir = amendments.find((item) => item.seq > freezeSeq && item.spec_dir !== null);
  return { seq: latest.seq, pending, specDir: explicitDir?.spec_dir ?? spec.spec_dir };
}
