import { decodeGateSnapshot } from "../../ledger/readiness/gate-snapshot";
import type { BoundReviewWaiver } from "../../ledger/review/risk-waivers-read";
import type { EventRecord } from "../../ledger/types";
import { redactAuditText } from "../../shared/redact";

/** Preserve the disposition facts attested at closing, even if later revoked. */
export function archivedReviewWaivers(events: EventRecord[]): BoundReviewWaiver[] {
  const closed = events.findLast((event) => event.event_type === "TASK_CLOSED");
  if (!closed) return [];
  const decoded = decodeGateSnapshot(closed.payload_json, closed.ts);
  return (
    decoded.snapshot?.attachments.flatMap(({ repo, branch, review_waivers }) =>
      review_waivers.map((review) => ({
        ...review,
        repo: redactAuditText(repo),
        branch: redactAuditText(branch),
        waiver_id: redactAuditText(review.waiver_id),
        role: redactAuditText(review.role),
        ...(review.reason !== undefined && { reason: redactAuditText(review.reason) }),
        ...(review.revisit !== undefined && { revisit: redactAuditText(review.revisit) }),
      })),
    ) ?? []
  );
}
