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

/**
 * Read the version and readiness evidence that the delivery checks can use.
 * The digest includes actual persisted payloads and does not depend on files
 * read a second time after the domain has validated them.
 */
function taskApprovalVersions(db: Database, ids: string[]) {
  return [...new Set(ids)].sort().map((task_id) => {
    const task = hasApprovalTable(db, "tasks")
      ? db.query("SELECT status,endpoint,verification_depth FROM tasks WHERE task_id=?").get(task_id)
      : null;
    const attachments = hasApprovalTable(db, "task_repos")
      ? db.query("SELECT * FROM task_repos WHERE task_id=? ORDER BY repo,branch").all(task_id)
      : [];
    const events = hasApprovalTable(db, "events")
      ? db
          .query<
            {
              seq: number;
              event_type: string;
              payload_json: string;
              repo: string | null;
              branch: string | null;
              sha: string | null;
            },
            [string]
          >(
            "SELECT seq,event_type,payload_json,repo,branch,sha FROM events WHERE task_id=? AND event_type IN ('SPEC_FROZEN','SPEC_AMENDED','SPEC_CONFIRMED','EVIDENCE_CAPTURED','EVIDENCE_ADVANCED','BASELINE_WAIVER_CREATED','BASELINE_WAIVER_APPROVED','BASELINE_WAIVER_REVOKED','RISK_WAIVER_CREATED','RISK_WAIVER_APPROVED','RISK_WAIVER_REVOKED','HANDOFF_RECORDED','SHIP_PLAN_BOUND') ORDER BY seq",
          )
          .all(task_id)
      : [];
    const freeze = events.findLast((event) => event.event_type === "SPEC_FROZEN");
    const currentSpec = freeze && JSON.parse(freeze.payload_json);
    return {
      task_id,
      task,
      attachments,
      freeze_seq: freeze?.seq ?? null,
      spec_hashes: currentSpec?.hashes ?? null,
      readiness_sha256: sha256String(canonicalJson(events)),
      readiness_seq: events.at(-1)?.seq ?? null,
    };
  });
}

/** Include the persisted release and exact-envelope bindings in the runbook identity. */
export function runbookApprovalFacts(ledger: { db: Database }, record: RunbookRecord) {
  const { db } = ledger;
  const releases = hasApprovalTable(db, "releases")
    ? db
        .query(
          "SELECT release_id,title,status,runbook_id,sql_files_json,rollback_plan,created_at,completed_at FROM releases WHERE runbook_id=? ORDER BY release_id",
        )
        .all(record.runbook_id)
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
  const tasks = taskApprovalVersions(db, [
    ...record.task_ids,
    ...releaseItems.map((item) => (item as { task_id: string }).task_id),
  ]);
  return { record, releases, releaseItems, exact, envelope, tasks };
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
  return { record, preparation, binding, runbook, tasks: taskApprovalVersions(db, [record.task_id]) };
}

/** Return pending and approved runbook IDs, with an empty result on historical ledgers without the table. */
export function approvalRunbookIds(db: Database) {
  if (!hasApprovalTable(db, "runbooks")) return [];
  return db
    .query<{ runbook_id: string }, []>(
      "SELECT runbook_id FROM runbooks WHERE status IN ('PENDING','APPROVED') ORDER BY created_at DESC, runbook_id",
    )
    .all();
}
