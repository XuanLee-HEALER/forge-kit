import { historicalReviewBindings } from "../spec/spec-state";
import { isSessionUuid } from "../../rollout/rollout-files";
import { reviewRolesForPaths } from "../review-facts/review-policy";
import { reviewCoverageGap, type ReviewRange } from "../review-facts/review-range";
import { readReviewReceipt } from "../review-facts/review-receipt";
import type { ReviewSettings } from "../../workbench/instance";
import type {
  EventRecord,
  TaskRepoRecord,
  TaskSpecState,
  TaskReadAccess,
  VerificationDepth,
} from "../base/types";
import { eventPayload } from "./advancement-receipts";

/** Read only independent native receipts from the current attachment and freeze. */
export function nativeReviewReceipts(
  events: EventRecord[],
  spec: Pick<TaskSpecState, "task_id" | "state" | "freeze_seq" | "evidence_floor_seq" | "review_floor_seq">,
  ledger: TaskReadAccess,
) {
  const bindings = historicalReviewBindings(ledger, spec.task_id);
  return events.flatMap((event) => {
    try {
      const receipt = readReviewReceipt(event, spec, ledger, bindings);
      if (!receipt?.native) return [];
      if (receipt.status === "pass") {
        const session = event.session_id;
        const payloadSession = eventPayload<{ meta?: { session_id?: unknown } }>(event).meta?.session_id;
        if (
          !session ||
          !isSessionUuid(session) ||
          typeof payloadSession !== "string" ||
          payloadSession.toLowerCase() !== session.toLowerCase()
        )
          return [];
      }
      return [{ ...receipt, seq: event.seq }];
    } catch {
      return [];
    }
  });
}

/** Prove role coverage using only real pass intervals, clipped to the selected target. */
export function proveNativeReview(
  receipts: ReturnType<typeof nativeReviewReceipts>,
  range: { base: string; head: string; live: string },
  attachment: TaskRepoRecord,
  settings: ReviewSettings | undefined,
  depth: VerificationDepth,
  paths: string[],
  ancestor: (older: string, newer: string) => boolean,
  through: number,
) {
  const { base, head, live } = range;
  const byRole = new Map<string, ReviewRange[]>();
  const issues = new Map<number, (typeof receipts)[number]>();
  for (const receipt of receipts) {
    if (receipt.seq > through) break;
    if (
      receipt.base === receipt.head ||
      receipt.base === head ||
      !ancestor(base, receipt.base) ||
      !ancestor(receipt.base, head) ||
      !ancestor(receipt.base, receipt.head) ||
      !ancestor(receipt.head, live)
    )
      continue;
    const reachesTarget = ancestor(head, receipt.head);
    if (!reachesTarget && !ancestor(receipt.head, head)) continue;
    if (receipt.status !== "pass") {
      issues.set(receipt.seq, receipt);
      continue;
    }
    const ranges = byRole.get(receipt.role) ?? [];
    ranges.push({ base: receipt.base, head: reachesTarget ? head : receipt.head });
    byRole.set(receipt.role, ranges);
    for (const [, reference] of receipt.summary.matchAll(/(?:\bseq\s+|#)([1-9]\d*)\b/gi)) {
      const seq = Number(reference);
      const issue = issues.get(seq);
      if (!issue || issue.role !== receipt.role || !ancestor(issue.head, receipt.head)) continue;
      if (
        ancestor(receipt.base, issue.base) ||
        (issue.status === "blocked" && ancestor(issue.head, receipt.base))
      )
        issues.delete(seq);
    }
  }

  if (issues.size)
    throw new Error(
      "unresolved independent review " +
        [...issues.values()].map(({ role, status, seq }) => `${role} ${status} #${seq}`).join(", "),
    );

  if (!paths.length) throw new Error("independent review requires a nonempty task baseline diff");
  const roles = reviewRolesForPaths(settings, depth, attachment.repo, paths);
  const required = roles.size > 0 ? [...roles.keys()] : [...byRole.keys()];
  const gaps = required.flatMap((role) => {
    const gap = reviewCoverageGap(byRole.get(role) ?? [], base, head, ancestor);
    return gap ? [role + " " + gap] : [];
  });
  if (!required.length || (roles.size ? gaps.length : gaps.length === required.length))
    throw new Error(
      "independent review pass required with a native session UUID for " +
        (gaps.length ? gaps.join(", ") : "at least one role with complete coverage"),
    );
}
