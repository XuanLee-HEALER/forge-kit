import type { EventRecord, LedgerReader, TaskSpecState } from "../base/types";
import { historicalReviewBindings, minimumReviewFloor } from "../spec/spec-state";
import { readHistoricalReviewReceipt, readReviewReceipt } from "../review-facts/review-receipt";
import { validOpenIssues } from "../review-facts/open-issues";

type ReviewTarget = Pick<EventRecord, "task_id" | "repo" | "branch" | "seq">;
type ResumeBoundaries = Map<string | null, number>;
interface RoleWindow {
  seqs: number[];
  recentIssues: (string[] | undefined)[];
}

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

/** Read native blocked contributions and their two latest issue lists within each role's window. */
function convergenceWindows(ledger: LedgerReader, current: ReviewTarget) {
  const boundary = ledger.db
    .query<{ seq: number }, [string, number, string | null]>(
      `SELECT seq FROM events
       WHERE task_id=? AND seq<? AND (
         (event_type='SPEC_CONFIRMED' AND NOT EXISTS (
           SELECT 1 FROM events AS pending WHERE pending.task_id=events.task_id
             AND pending.seq < events.seq AND pending.event_type='SPEC_AMENDED'
             AND pending.seq > COALESCE((SELECT MAX(frozen.seq) FROM events AS frozen
               WHERE frozen.task_id=events.task_id AND frozen.event_type='SPEC_FROZEN'
                 AND frozen.seq<events.seq), 0)
             AND CASE WHEN json_valid(pending.payload_json)
               THEN json_extract(pending.payload_json, '$.scope') IN ('requirement', 'invariant') END
         )) OR (event_type='SPEC_AMENDED' AND CASE WHEN json_valid(payload_json)
             THEN json_extract(payload_json, '$.scope') IN ('requirement', 'invariant')
               AND (json_type(payload_json, '$.repos') IS NULL OR
                 EXISTS (SELECT 1 FROM json_each(payload_json, '$.repos') WHERE value=?)) END)
       ) ORDER BY seq DESC LIMIT 1`,
    )
    .get(current.task_id, current.seq, current.repo);
  const resumes = resumeBoundaries(ledger, current);
  const bindings = historicalReviewBindings(ledger, current.task_id);
  const passed = new Set<string>();
  const blocked = new Map<string, RoleWindow>();
  for (const event of nativeReviewEvents(
    ledger,
    current,
    Math.max(boundary?.seq ?? 0, resumes.get(null) ?? 0),
  )) {
    const review = readHistoricalReviewReceipt(event, bindings, current.repo);
    if (!review || passed.has(review.role) || event.seq <= resumeFloor(resumes, review.role)) continue;
    const issues = review.open_issues;
    if (issues !== undefined && (review.status !== "blocked" || !validOpenIssues(issues))) continue;
    if (review.status === "pass") passed.add(review.role);
    if (review.status === "blocked") {
      const window = blocked.get(review.role) ?? { seqs: [], recentIssues: [] };
      window.seqs.push(event.seq);
      if (window.recentIssues.length < 2) window.recentIssues.push(issues);
      blocked.set(review.role, window);
    }
  }
  return blocked;
}

/** Preserve the blocked sequence lists used by scoped breaker recovery. */
export function convergenceContributions(ledger: LedgerReader, current: ReviewTarget) {
  return new Map([...convergenceWindows(ledger, current)].map(([role, window]) => [role, window.seqs]));
}

/** Compare adjacent issue lists, retaining the legacy three-round rule when IDs are omitted. */
export function convergenceStall(ledger: LedgerReader, current: ReviewTarget, role: string) {
  const window = convergenceWindows(ledger, current).get(role);
  const count = window?.seqs.length ?? 0;
  const [latest, previous] = window?.recentIssues ?? [];
  if (latest === undefined) return { count, triggered: count >= 3 };
  const previousIds = new Set(previous);
  const stalledIssues = latest.filter((id) => previousIds.has(id));
  return { count, triggered: stalledIssues.length > 0, stalledIssues };
}

/** Read current-freeze L3 contributions, retaining the shared pass boundary across role resets. */
export function l3Contributions(ledger: LedgerReader, current: ReviewTarget, spec: TaskSpecState) {
  const resumes = resumeBoundaries(ledger, current);
  const bindings = historicalReviewBindings(ledger, current.task_id);
  const floor = Math.max(
    minimumReviewFloor(spec, current.repo, bindings) - 1,
    spec.freeze_seq ?? 0,
    resumes.get(null) ?? 0,
  );
  const blocked = new Map<string, number[]>();
  for (const event of nativeReviewEvents(ledger, current, floor)) {
    const review = readReviewReceipt(event, spec, ledger, bindings);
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
