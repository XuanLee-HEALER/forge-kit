import { historicalReviewBindings } from "../spec/spec-state";
import type { LedgerReader } from "../base/types";
import type { EventRecord } from "../base/types";
import { readHistoricalReviewReceipt } from "../review-facts/review-receipt";

/** Count native blocked reviews since the last pass or requirement boundary for this exact review group. */
export function convergenceBlocked(ledger: LedgerReader, current: EventRecord, role: string) {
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
  const records = ledger.db
    .query<EventRecord, [string, string | null, string | null, number, number, string]>(
      `SELECT * FROM events
       WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=? AND seq>? AND seq<=?
         AND event_type='EVIDENCE_CAPTURED' AND actor='subagent'
         AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.kind')='review'
           AND json_extract(payload_json, '$.source')='subagent'
           AND json_extract(payload_json, '$.meta.role')=? END
       ORDER BY seq DESC`,
    )
    .iterate(current.task_id, current.repo, current.branch, boundary?.seq ?? 0, current.seq, role);
  const bindings = historicalReviewBindings(ledger, current.task_id);
  let blocked = 0;
  for (const event of records) {
    const review = readHistoricalReviewReceipt(event, bindings);
    if (review?.status === "pass") break;
    if (review?.status === "blocked") blocked++;
  }
  return blocked;
}
