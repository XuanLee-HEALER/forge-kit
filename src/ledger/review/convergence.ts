import type { EventRecord, LedgerReader, TaskSpecState } from "../base/types";
import { historicalReviewBindings, minimumReviewFloor } from "../spec/spec-state";
import { readHistoricalReviewReceipt, readReviewReceipt } from "../review-facts/review-receipt";

type ReviewTarget = Pick<EventRecord, "task_id" | "repo" | "branch" | "seq">;
type ResumeBoundaries = Map<string | null, number>;

/** Read each role's most recent reset and the shared reset for this target. */
function resumeBoundaries(ledger: LedgerReader, current: ReviewTarget): ResumeBoundaries {
  const rows = ledger.db
    .query<{ role: string | null; seq: number }, [string, string | null, string | null, number]>(
      `SELECT json_extract(payload_json, '$.role') AS role, MAX(seq) AS seq FROM events
       WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=? AND seq<=?
         AND event_type='REVIEW_BREAKER_RESUMED'
         AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.role') IN ('text', 'null') END
       GROUP BY role`,
    )
    .all(current.task_id, current.repo, current.branch, current.seq);
  return new Map(rows.map(({ role, seq }) => [role, seq]));
}

function resumeFloor(boundaries: ResumeBoundaries, role: string) {
  return Math.max(boundaries.get(null) ?? 0, boundaries.get(role) ?? 0);
}

function nativeReviewEvents(ledger: LedgerReader, current: ReviewTarget, floor: number) {
  return ledger.db
    .query<EventRecord, [string, string | null, string | null, number, number]>(
      `SELECT * FROM events
       WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=? AND seq>? AND seq<=?
         AND event_type='EVIDENCE_CAPTURED' AND actor='subagent'
         AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.kind')='review'
           AND json_extract(payload_json, '$.source')='subagent' END
       ORDER BY seq DESC`,
    )
    .iterate(current.task_id, current.repo, current.branch, floor, current.seq);
}

/** Read native blocked contributions since each role's last pass or requirement/reset boundary. */
export function convergenceContributions(ledger: LedgerReader, current: ReviewTarget) {
  const boundary = ledger.db
    .query<{ seq: number }, [string, number]>(
      `SELECT seq FROM events
       WHERE task_id=? AND seq<? AND (
         event_type='SPEC_CONFIRMED' OR (
           event_type='SPEC_AMENDED' AND CASE WHEN json_valid(payload_json)
             THEN json_extract(payload_json, '$.scope') IN ('requirement', 'invariant') END
         )
       ) ORDER BY seq DESC LIMIT 1`,
    )
    .get(current.task_id, current.seq);
  const resumes = resumeBoundaries(ledger, current);
  const bindings = historicalReviewBindings(ledger, current.task_id);
  const passed = new Set<string>();
  const blocked = new Map<string, number[]>();
  for (const event of nativeReviewEvents(
    ledger,
    current,
    Math.max(boundary?.seq ?? 0, resumes.get(null) ?? 0),
  )) {
    const review = readHistoricalReviewReceipt(event, bindings);
    if (!review || passed.has(review.role) || event.seq <= resumeFloor(resumes, review.role)) continue;
    if (review.status === "pass") passed.add(review.role);
    if (review.status === "blocked") {
      const seqs = blocked.get(review.role) ?? [];
      seqs.push(event.seq);
      blocked.set(review.role, seqs);
    }
  }
  return blocked;
}

/** Count native blocked reviews for the exact review group. */
export function convergenceBlocked(ledger: LedgerReader, current: ReviewTarget, role: string) {
  return convergenceContributions(ledger, current).get(role)?.length ?? 0;
}

/** Read current-freeze L3 contributions, retaining the shared pass boundary across role resets. */
export function l3Contributions(ledger: LedgerReader, current: ReviewTarget, spec: TaskSpecState) {
  const resumes = resumeBoundaries(ledger, current);
  const floor = Math.max(minimumReviewFloor(spec) - 1, spec.freeze_seq ?? 0, resumes.get(null) ?? 0);
  const blocked = new Map<string, number[]>();
  for (const event of nativeReviewEvents(ledger, current, floor)) {
    const review = readReviewReceipt(event, spec, ledger);
    if (!review?.native) continue;
    if (review.status === "pass") break;
    if (review.status === "blocked" && event.seq > resumeFloor(resumes, review.role)) {
      const seqs = blocked.get(review.role) ?? [];
      seqs.push(event.seq);
      blocked.set(review.role, seqs);
    }
  }
  return blocked;
}

/** Count the independent cross-role blocked segment used by the L3 breaker. */
export function consecutiveBlocked(ledger: LedgerReader, current: ReviewTarget, spec: TaskSpecState) {
  return [...l3Contributions(ledger, current, spec).values()].reduce((count, seqs) => count + seqs.length, 0);
}
