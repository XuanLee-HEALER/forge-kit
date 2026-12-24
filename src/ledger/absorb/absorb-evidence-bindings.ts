import { historicalReviewBindings, minimumReviewFloor, roleReviewFloor } from "../spec/spec-state";
import type { ReviewRole } from "../../workbench/config";
import type { VerificationEnvironment } from "../../workbench/instance";
import type { EventRecord, TaskReadAccess, TaskRepoRecord, TaskSpecState, VerificationDepth } from "../types";

type Attachment = Pick<TaskRepoRecord, "task_id" | "repo" | "branch" | "base_sha">;
type Floor = TaskSpecState["evidence_floor_seq"];

export interface SourceReference {
  seq: number;
  entry_hash: string;
}

export interface RequiredEvidenceProof {
  kind: string;
  source: SourceReference;
  advancement?: SourceReference;
}

export interface LockedTestUpdate {
  path: string;
  old_sha256: string;
  new_sha256: string;
  old_blob: string;
  new_blob: string;
  mode: string;
}

export interface ReviewReference extends SourceReference {
  /** A blocked range counts only together with the later native pass that explicitly resolved it. */
  resolved_by?: SourceReference;
  role: string;
  base: string;
  head: string;
  report_sha256: string;
}

export interface VerificationProof {
  inherited: boolean;
  reason?: string;
  source?: SourceReference;
  policy_sha256?: string;
  environment?: VerificationEnvironment;
  waivers?: VerificationWaiverReference[];
}

export interface VerificationWaiverReference {
  stage_id: string;
  waiver_id: string;
  waiver_approval_seq: number;
  targeted_seq: number;
}

export interface AbsorbedProof {
  repo: string;
  branch: string;
  base_sha: string;
  old_head: string;
  new_head: string;
  child_head: string;
  child_base: string;
  child_branch: string;
  parent_attachment_seq: number | null;
  parent_review_floor: number;
  parent_review_floors?: TaskSpecState["review_floor_seq"];
  parent_verification_floor: number;
  review_sources: ReviewReference[];
  verification: VerificationProof;
  required_evidence?: RequiredEvidenceProof[];
  locked_test_updates?: LockedTestUpdate[];
}

export interface ClosedEvidence {
  closed_repos: (TaskRepoRecord & { attachment_seq: number })[];
  freeze_seq: number | null;
  verification_depth: VerificationDepth;
  evidence_floor_seq: Floor;
  review_floor_seq?: TaskSpecState["review_floor_seq"];
  force_incomplete?: boolean;
}

interface AbsorbedPayload {
  child_id: string;
  close_seq: number;
  close_hash: string;
  freeze_seq: number | null;
  results: AbsorbedProof[];
}

export interface BoundAbsorption {
  seq: number;
  proof: AbsorbedProof;
  close: ClosedEvidence;
  child: ClosedEvidence["closed_repos"][number];
  close_seq: number;
}

/** Identify the current mount lifetime. Reattaching an active branch can update its recorded head. */
export function attachmentGeneration(ledger: TaskReadAccess, attachment: Attachment, before = Infinity) {
  const rows = ledger.db
    .query<{ seq: number; event_type: string }, [string, string, string, number]>(
      `SELECT seq, event_type FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?)
      AND branch=? AND seq<? AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') ORDER BY seq DESC`,
    )
    .iterate(attachment.task_id, attachment.repo, attachment.branch, before);
  let first: number | null = null;
  for (const row of rows) {
    if (row.event_type === "REPO_DETACHED") break;
    first = row.seq;
  }
  return first;
}

/** Resolve a hash-bound event from its originating task without replaying unrelated task streams. */
export function referencedEvent(ledger: TaskReadAccess, task: string, ref: SourceReference) {
  return ledger.db
    .query<EventRecord, [string, number, string]>(
      "SELECT * FROM events WHERE task_id=? AND seq=? AND entry_hash=?",
    )
    .get(task, ref.seq, ref.entry_hash);
}

/** Read only proofs for the current parent freeze, floor, and attachment lifetime. */
export function boundAbsorptions(
  ledger: TaskReadAccess,
  attachment: Attachment,
  spec: TaskSpecState,
  kind: "review" | "verify" | "required",
): BoundAbsorption[] {
  if (spec.state !== "FROZEN" || spec.freeze_seq === null) return [];
  const floor =
    kind === "review"
      ? minimumReviewFloor(spec)
      : kind === "verify"
        ? verificationFloor(spec.evidence_floor_seq)
        : 0;
  const events = ledger.db
    .query<{ seq: number; payload_json: string }, [string, number]>(
      `SELECT seq,payload_json FROM events WHERE task_id=? AND event_type='CHILD_ABSORBED' AND seq>=? ORDER BY seq`,
    )
    .all(attachment.task_id, kind === "review" ? floor : Math.max(floor, spec.freeze_seq + 1));
  if (!events.length) return [];
  const generation = attachmentGeneration(ledger, attachment);
  if (generation === null) return [];
  const result: BoundAbsorption[] = [];
  const bindings = kind === "review" ? historicalReviewBindings(ledger, attachment.task_id) : undefined;
  for (const ev of events) {
    const payload = JSON.parse(ev.payload_json) as AbsorbedPayload;
    if ((kind !== "review" && payload.freeze_seq !== spec.freeze_seq) || !Array.isArray(payload.results))
      continue;
    const proof = payload.results.find(
      (row) => row.repo === attachment.repo && row.branch === attachment.branch,
    );
    if (
      !proof ||
      proof.base_sha !== attachment.base_sha ||
      proof.parent_attachment_seq !== generation ||
      (kind === "verify" && proof.parent_verification_floor !== floor)
    )
      continue;
    if (kind === "review") {
      const original = payload.freeze_seq === null ? undefined : bindings?.get(payload.freeze_seq);
      if (
        !original ||
        payload.freeze_seq === null ||
        ev.seq <= payload.freeze_seq ||
        ev.seq >= original.until
      )
        continue;
      if (proof.parent_review_floor !== original.floor || !Array.isArray(proof.review_sources)) continue;
      const sources = proof.review_sources.filter(({ role }) => {
        const originalRole = original.roles?.[role as ReviewRole] ?? original.floor;
        return (
          ev.seq >= roleReviewFloor(spec, role) &&
          (original.roles
            ? proof.parent_review_floors?.[role as ReviewRole] === originalRole
            : !proof.parent_review_floors)
        );
      });
      // Keep the integration edge even when a role's sources have expired.
      proof.review_sources = sources;
    }
    const childTask = ledger.getTask(payload.child_id);
    if (childTask?.parent_task_id !== attachment.task_id || childTask.status !== "CLOSED") continue;
    const closeEvent = referencedEvent(ledger, payload.child_id, {
      seq: payload.close_seq,
      entry_hash: payload.close_hash,
    });
    if (!closeEvent || closeEvent.event_type !== "TASK_CLOSED") continue;
    const close = JSON.parse(closeEvent.payload_json) as ClosedEvidence;
    if (close.force_incomplete) continue;
    const child = close.closed_repos?.find(
      (row) =>
        row.task_id === payload.child_id &&
        row.repo === proof.repo &&
        row.branch === proof.child_branch &&
        row.base_sha === proof.child_base &&
        row.head_sha === proof.child_head,
    );
    if (!child || attachmentGeneration(ledger, child, closeEvent.seq) !== child.attachment_seq) continue;
    result.push({ seq: ev.seq, proof, close, child, close_seq: closeEvent.seq });
  }
  return result;
}

/** The configured verification gate shares the lint and test evidence floors. */
export function verificationFloor(floors: Floor) {
  return Math.max(floors.lint, floors.test);
}
