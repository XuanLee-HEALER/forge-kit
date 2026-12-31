import { historicalReviewBindings, minimumReviewFloor, uniformReviewFloors } from "../spec/spec-state";
import { reviewAncestry, reviewBaseline } from "../review-facts/review-range";
import { readReviewReceipt, type ReviewReceipt } from "../review-facts/review-receipt";
import {
  referencedEvent,
  type BoundAbsorption,
  type ClosedEvidence,
  type ReviewReference,
} from "./absorb-evidence-bindings";
import type { EventRecord, TaskReadAccess, TaskRepoRecord } from "../base/types";

type ClosedAttachment = ClosedEvidence["closed_repos"][number];

/** Review receipts only depend on this immutable subset of the closed specification. */
function closedSpec(child: TaskRepoRecord, close: ClosedEvidence) {
  return {
    task_id: child.task_id,
    state: "FROZEN",
    freeze_seq: close.freeze_seq,
    evidence_floor_seq: close.evidence_floor_seq,
    review_floor_seq: close.review_floor_seq ?? uniformReviewFloors(close.freeze_seq ?? 0),
  } as const;
}

/** Read source evidence from the precise child attachment lifetime and freeze. */
function sourceReceipt(
  ledger: TaskReadAccess,
  ev: EventRecord,
  child: ClosedAttachment,
  close: ClosedEvidence,
  closeSeq: number,
  bindings: ReturnType<typeof historicalReviewBindings>,
) {
  if (
    ev.task_id !== child.task_id ||
    ev.repo !== child.repo ||
    ev.branch !== child.branch ||
    ev.seq <= child.attachment_seq ||
    ev.seq >= closeSeq
  )
    return;
  const receipt = readReviewReceipt(ev, closedSpec(child, close), ledger, bindings);
  return receipt?.native ? receipt : undefined;
}

/** Collect original passing independent reviews, honoring the child's issue-resolution references. */
export function closedReviewSources(
  ledger: TaskReadAccess,
  child: ClosedAttachment,
  close: ClosedEvidence,
  closeSeq: number,
  dir: string,
) {
  if (!child.base_sha || !child.head_sha || close.freeze_seq === null) return [];
  const bindings = historicalReviewBindings(ledger, child.task_id);
  const rows = ledger.db
    .query<EventRecord, [string, string, string, number, number]>(
      `SELECT * FROM events WHERE task_id=? AND repo=? AND branch=? AND seq>=? AND seq<?
       AND event_type='EVIDENCE_CAPTURED' AND actor='subagent'
       AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.kind')='review' END
       ORDER BY seq`,
    )
    .iterate(
      child.task_id,
      child.repo,
      child.branch,
      Math.max(child.attachment_seq + 1, minimumReviewFloor(closedSpec(child, close), child.repo, bindings)),
      closeSeq,
    );
  const refs: ReviewReference[] = [];
  const issues = new Map<number, ReviewReceipt & { entry_hash: string }>();
  const ancestor = reviewAncestry(dir);
  const base = reviewBaseline(dir, child.base_sha);
  for (const ev of rows) {
    const receipt = sourceReceipt(ledger, ev, child, close, closeSeq, bindings);
    if (
      !receipt ||
      receipt.base === receipt.head ||
      !ancestor(base, receipt.base) ||
      !ancestor(receipt.base, receipt.head) ||
      !ancestor(receipt.head, child.head_sha)
    )
      continue;
    if (receipt.status !== "pass") {
      issues.set(ev.seq, { ...receipt, entry_hash: ev.entry_hash });
      continue;
    }
    refs.push({
      seq: ev.seq,
      entry_hash: ev.entry_hash,
      role: receipt.role,
      base: receipt.base,
      head: receipt.head,
      report_sha256: receipt.report_sha256,
    });
    for (const [, reference] of receipt.summary.matchAll(/(?:\bseq\s+|#)([1-9]\d*)\b/gi)) {
      const seq = Number(reference);
      const issue = issues.get(seq);
      if (
        issue?.role === receipt.role &&
        ancestor(issue.head, receipt.head) &&
        (ancestor(receipt.base, issue.base) ||
          (issue.status === "blocked" && ancestor(issue.head, receipt.base)))
      ) {
        // Match native readiness: an explicit incremental repair also closes the reviewed prefix.
        // An incomplete review or a waiver never supplies independent coverage here.
        if (issue.status === "blocked" && ancestor(issue.head, receipt.base))
          refs.push({
            seq,
            entry_hash: issue.entry_hash,
            role: issue.role,
            base: issue.base,
            head: issue.head,
            report_sha256: issue.report_sha256,
            resolved_by: { seq: ev.seq, entry_hash: ev.entry_hash },
          });
        issues.delete(seq);
      }
    }
  }
  // A role whose later review remains unresolved has not passed its affected scope.
  return refs.filter(
    (ref) =>
      ![...issues.values()].some(
        (issue) =>
          issue.role === ref.role && !(ancestor(ref.head, issue.base) || ancestor(issue.head, ref.base)),
      ),
  );
}

/** Recheck the source event's immutable role, interval, and report digest when applying its reference. */
export function readAbsorbedReviewSources(ledger: TaskReadAccess, binding: BoundAbsorption) {
  const { child, close, close_seq, proof } = binding;
  const bindings = historicalReviewBindings(ledger, child.task_id);
  return proof.review_sources.filter((ref) => {
    const ev = referencedEvent(ledger, child.task_id, ref);
    const receipt = ev && sourceReceipt(ledger, ev, child, close, close_seq, bindings);
    if (
      !receipt ||
      receipt.role !== ref.role ||
      receipt.base !== ref.base ||
      receipt.head !== ref.head ||
      receipt.report_sha256 !== ref.report_sha256
    )
      return false;
    if (!ref.resolved_by) return receipt.status === "pass";
    if (receipt.status !== "blocked" || ref.resolved_by.seq <= ref.seq) return false;
    const resolution = referencedEvent(ledger, child.task_id, ref.resolved_by);
    const pass = resolution && sourceReceipt(ledger, resolution, child, close, close_seq, bindings);
    return (
      pass?.status === "pass" &&
      pass.role === ref.role &&
      [...pass.summary.matchAll(/(?:\bseq\s+|#)([1-9]\d*)\b/gi)].some((match) => Number(match[1]) === ref.seq)
    );
  });
}
