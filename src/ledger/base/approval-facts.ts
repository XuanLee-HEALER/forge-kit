import type { Database } from "bun:sqlite";
import { canonicalJson, sha256String, type RunbookRecord, type TaskRecord } from "./types";

export type PendingKind =
  | "spec"
  | "runbook"
  | "fast_track"
  | "review_waiver"
  | "baseline_waiver"
  | "break_glass";

export type ApprovalCheck = (kind: PendingKind, facts: unknown, db: Database) => void;

/** Hash the actual approval facts, without depending on their redacted presentation. */
export function approvalFingerprint(kind: PendingKind, facts: unknown): string {
  return sha256String(canonicalJson({ kind, facts: JSON.parse(JSON.stringify(facts)) }));
}

export function hasApprovalTable(db: Database, name: string): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** Use the document hash obtained from the same bytes that will be confirmed. */
export function specApprovalFacts(task: TaskRecord, docPath: string, specDir: string, docSha256: string) {
  return { task, doc_path: docPath, spec_dir: specDir, doc_sha256: docSha256 };
}

/** Include the persisted release and exact-envelope bindings in the runbook identity. */
export function runbookApprovalFacts(ledger: { db: Database }, record: RunbookRecord) {
  const { db } = ledger;
  const releases = hasApprovalTable(db, "releases")
    ? db.query("SELECT * FROM releases WHERE runbook_id=? ORDER BY release_id").all(record.runbook_id)
    : [];
  const releaseItems =
    releases.length && hasApprovalTable(db, "release_items")
      ? db
          .query(
            "SELECT i.* FROM release_items i JOIN releases r USING(release_id) WHERE r.runbook_id=? ORDER BY i.release_id,i.merge_order,i.task_id,i.repo,i.pr_number",
          )
          .all(record.runbook_id)
      : [];
  const exact = hasApprovalTable(db, "exact_ship_envelopes")
    ? db.query("SELECT * FROM exact_ship_envelopes WHERE runbook_id=?").get(record.runbook_id)
    : null;
  const envelope =
    exact && hasApprovalTable(db, "fast_track_envelopes")
      ? db
          .query(
            "SELECT e.* FROM fast_track_envelopes e JOIN exact_ship_envelopes x USING(envelope_id) WHERE x.runbook_id=?",
          )
          .get(record.runbook_id)
      : null;
  return { record, releases, releaseItems, exact, envelope };
}

/** Bind the original preparation and any exact action plan to the actual envelope row. */
export function fastTrackApprovalFacts(
  ledger: { db: Database },
  record: { envelope_id: string; task_id: string },
) {
  const { db } = ledger;
  const preparation = db
    .query(
      "SELECT seq,payload_json FROM events WHERE task_id=? AND event_type='FAST_TRACK_PREPARED' AND json_valid(payload_json) AND json_extract(payload_json,'$.envelope_id')=? ORDER BY seq LIMIT 1",
    )
    .get(record.task_id, record.envelope_id);
  const binding = hasApprovalTable(db, "exact_ship_envelopes")
    ? db.query("SELECT * FROM exact_ship_envelopes WHERE envelope_id=?").get(record.envelope_id)
    : null;
  const runbook =
    binding && hasApprovalTable(db, "runbooks")
      ? db
          .query(
            "SELECT r.* FROM runbooks r JOIN exact_ship_envelopes x USING(runbook_id) WHERE x.envelope_id=?",
          )
          .get(record.envelope_id)
      : null;
  return { record, preparation, binding, runbook };
}
