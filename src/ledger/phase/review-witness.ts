import { bindingRoles } from "../spec/review-floors";
import { installedInstance } from "../../workflow/workflow-config";
import type { EventRecord, TaskReadAccess, TaskRepoRecord } from "../base/types";
import { requiredReviewRoles } from "../review-facts/review-policy";
import {
  compareReviewTrees,
  reviewAncestry,
  reviewBaseline,
  reviewCoverageGap,
} from "../review-facts/review-range";
import { readHistoricalReviewReceipt, type ReviewReceipt } from "../review-facts/review-receipt";
import { listRiskWaivers, matchesRiskReview } from "../review-facts/risk-waivers-read";
import { historicalReviewBindings } from "../spec/spec-state";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import type { CheckpointTarget, PhaseTarget } from "./phase-types";
import { canonicalRepoPath, reviewRoles } from "../../workbench/config";

type BoundReceipt = ReviewReceipt & { seq: number; freeze_seq: number };

/** Resolve actual native passes and unresolved issues at the requested event boundary. */
export function phaseReviewFacts(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  head: string,
  dir: string,
  freezeSeq: number,
  before: number,
  floor: number,
) {
  const ancestor = reviewAncestry(dir);
  const original = reviewBaseline(dir, attachment.base_sha ?? "");
  const bindings = historicalReviewBindings(ledger, attachment.task_id);
  const binding = bindings.get(freezeSeq);
  if (!binding || before > binding.until) throw new Error("Phase review has no valid frozen binding");
  const events = ledger.db
    .query<EventRecord, [string, string, string, number]>(
      `SELECT * FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=?
       AND seq < ? AND (event_type IN ('REPO_ATTACHED','REPO_DETACHED')
         OR (event_type='EVIDENCE_CAPTURED' AND json_valid(payload_json)
         AND json_extract(payload_json,'$.kind')='review' AND json_extract(payload_json,'$.source')='subagent'))
       ORDER BY seq`,
    )
    .all(attachment.task_id, attachment.repo, attachment.branch, before);
  let attachedBase: string | undefined;
  const passes: BoundReceipt[] = [];
  const issues = new Map<number, BoundReceipt>();
  for (const event of events) {
    if (event.event_type === "REPO_ATTACHED" || event.event_type === "REPO_DETACHED") {
      // An attachment change cuts off positive coverage, but keeps issue disposition history.
      passes.length = 0;
      attachedBase =
        event.event_type === "REPO_ATTACHED"
          ? (JSON.parse(event.payload_json) as { base_sha?: string }).base_sha
          : undefined;
      continue;
    }
    if (!attachedBase) continue;
    const receipt = readHistoricalReviewReceipt(event, bindings, attachment.repo);
    if (!receipt) continue;
    const role = reviewRoles.find((role) => role === receipt.role);
    if (!role || event.seq < (bindingRoles(binding, attachment.repo)?.[role] ?? freezeSeq)) continue;
    const bound = { ...receipt, seq: event.seq, freeze_seq: JSON.parse(event.payload_json).meta.freeze_seq };
    if (receipt.status !== "pass") {
      issues.set(event.seq, bound);
      continue;
    }
    if (
      receipt.base === receipt.head ||
      !ancestor(original, receipt.base) ||
      !ancestor(reviewBaseline(dir, attachedBase), receipt.base) ||
      !ancestor(receipt.base, receipt.head) ||
      !ancestor(receipt.head, head) ||
      compareReviewTrees(dir, receipt.base, receipt.head) !== "changed"
    )
      continue;
    if (event.seq >= floor) passes.push(bound);
    for (const [, reference] of receipt.summary.matchAll(/(?:\bseq\s+|#)([1-9]\d*)\b/gi)) {
      const seq = Number(reference);
      const issue = issues.get(seq);
      if (!issue || seq >= event.seq || issue.role !== receipt.role || !ancestor(issue.head, receipt.head))
        continue;
      if (
        ancestor(receipt.base, issue.base) ||
        (issue.status === "blocked" && ancestor(issue.head, receipt.base))
      )
        issues.delete(seq);
    }
  }
  for (const waiver of listRiskWaivers(ledger, { task: attachment.task_id, before })) {
    const issue = issues.get(waiver.review_seq);
    if (
      waiver.status === "APPROVED" &&
      waiver.approval_seq !== undefined &&
      canonicalRepoPath(ledger.workbenchRoot, waiver.repo) === attachment.repo &&
      waiver.branch === attachment.branch &&
      issue &&
      matchesRiskReview(waiver, { review: issue, freeze_seq: issue.freeze_seq })
    )
      issues.delete(waiver.review_seq);
  }
  return { passes, issues };
}

/** Require continuous coverage from actual passing reports, independent of issue disposition. */
function reviewWitness(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  base: string,
  head: string,
  dir: string,
  freezeSeq: number,
  before: number,
  floor: number,
  requiredRoles: string[],
) {
  const ancestor = reviewAncestry(dir);
  const original = reviewBaseline(dir, attachment.base_sha ?? "");
  if (!ancestor(original, base) || !ancestor(base, head) || compareReviewTrees(dir, base, head) !== "changed")
    throw new Error("Phase review requires a nonempty range inside the task baseline and HEAD");
  const { passes, issues } = phaseReviewFacts(ledger, attachment, head, dir, freezeSeq, before, floor);
  if (issues.size)
    throw new Error("Unresolved phase reviews: " + [...issues.keys()].map((seq) => "#" + seq).join(", "));
  const configured = requiredRoles.length ? requiredRoles : [...new Set(passes.map((pass) => pass.role))];
  const review_seqs: number[] = [];
  const covered = (ranges: BoundReceipt[]) => !reviewCoverageGap(ranges, base, head, ancestor);
  for (const role of configured) {
    let ranges = passes.filter((pass) => pass.role === role);
    if (!covered(ranges)) {
      if (requiredRoles.length) throw new Error("Missing passing phase review coverage for " + role);
      continue;
    }
    // Retain only the receipts necessary to reproduce the continuous coverage.
    for (const candidate of ranges) {
      const remaining = ranges.filter((pass) => pass !== candidate);
      if (covered(remaining)) ranges = remaining;
    }
    review_seqs.push(...ranges.map((pass) => pass.seq));
    if (!requiredRoles.length) break;
  }
  if (!review_seqs.length) throw new Error("Missing passing phase review coverage");
  return review_seqs.sort((a, b) => a - b);
}

/** Collect the checkpoint's passing review receipts under the policy in force now. */
export function collectPhaseReview(
  ledger: TaskReadAccess,
  taskId: string,
  attachment: TaskRepoRecord,
  target: PhaseTarget,
  head: string,
  freezeSeq: number,
  _startSeq: number,
  floor = 0,
) {
  const task = ledger.getTask(taskId);
  if (!task) throw new Error("Unknown task " + taskId);
  if (attachment.task_id !== taskId || target.repo !== attachment.repo || target.branch !== attachment.branch)
    throw new Error("Phase review target does not match the task attachment");
  const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
  const settings = installedInstance(ledger.workbenchRoot)?.review?.value;
  const required_review_roles = [
    ...requiredReviewRoles(
      settings,
      task.verification_depth,
      attachment.repo,
      dir,
      target.base_sha,
      head,
      true,
    ).keys(),
  ].sort();
  const review_seqs = reviewWitness(
    ledger,
    attachment,
    target.base_sha,
    head,
    dir,
    freezeSeq,
    Infinity,
    floor,
    required_review_roles,
  );
  return { review_seqs, required_review_roles };
}

/** Replay the exact witness without applying a later freeze or review policy. */
export function validateHistoricalReview(
  ledger: TaskReadAccess,
  taskId: string,
  attachment: TaskRepoRecord,
  target: CheckpointTarget,
  freezeSeq: number,
  checkpointSeq: number,
  startSeq: number,
  floor = 0,
) {
  try {
    if (
      startSeq >= checkpointSeq ||
      taskId !== attachment.task_id ||
      target.repo !== attachment.repo ||
      target.branch !== attachment.branch ||
      !Array.isArray(target.required_review_roles) ||
      new Set(target.required_review_roles).size !== target.required_review_roles.length ||
      target.required_review_roles.some((role) => !reviewRoles.some((known) => known === role))
    )
      return false;
    const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
    const actual = reviewWitness(
      ledger,
      attachment,
      target.base_sha,
      target.checkpoint_sha,
      dir,
      freezeSeq,
      checkpointSeq,
      floor,
      target.required_review_roles,
    );
    return (
      Array.isArray(target.review_seqs) &&
      actual.length === target.review_seqs.length &&
      actual.every((seq, index) => seq === target.review_seqs[index])
    );
  } catch {
    return false;
  }
}
