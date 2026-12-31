import { bindingRoles } from "../spec/review-floors";
import { RangeError as GitRangeError, withObjectReader } from "../../git/range-objects";
import { resolveVerificationForRepo } from "../../workbench/instance";
import { installedInstance } from "../../workflow/workflow-config";
import {
  attachmentGeneration,
  verificationFloor,
  type ClosedEvidence,
} from "../absorb-facts/absorb-evidence-bindings";
import { planLockedTestUpdates } from "./absorb-locked-tests";
import { planAbsorbedRequiredEvidence } from "./absorb-required-evidence";
import { absorbedReviewCoverage, absorbedReviewGaps } from "../absorb-facts/absorb-review-graph";
import { closedReviewSources } from "../absorb-facts/absorb-review-sources";
import { matchingAbsorptionPolicy, planAbsorbedVerification } from "../absorb-facts/absorb-verification";
import { parentReviewFacts } from "../review-evaluation/review-readiness";
import { ReviewGitError, reviewAncestry, reviewBaseline } from "../review-facts/review-range";
import { getSpecState, historicalReviewBindings } from "../spec/spec-state";
import type { TaskQueryReader } from "../base/read-queries";
import type { EventRecord, TaskRepoRecord } from "../base/types";

/** Bind original child evidence to one proven parent increment without emitting new evidence facts. */
export function planEvidence(
  ledger: TaskQueryReader,
  parent: TaskRepoRecord,
  child: TaskRepoRecord,
  closeEvent: EventRecord,
  newHead: string,
  dir: string,
  existing: boolean,
) {
  const close = JSON.parse(closeEvent.payload_json) as ClosedEvidence;
  const frozenChild = close.closed_repos.find(
    (row) => row.repo === child.repo && row.branch === child.branch,
  );
  if (!frozenChild || !child.base_sha || !child.head_sha || !parent.base_sha || !parent.head_sha)
    throw new Error("Missing closed evidence binding for " + child.repo);
  const parentTask = ledger.getTask(parent.task_id);
  if (!parentTask) throw new Error("Missing parent task: " + parent.task_id);
  const spec = getSpecState(ledger, parent.task_id, { metadataOnly: true });
  const instance = installedInstance(ledger.workbenchRoot);
  const base = reviewBaseline(dir, parent.base_sha);
  const childBase = reviewBaseline(dir, child.base_sha);
  const childHead = child.head_sha;
  const oldHead = parent.head_sha;
  let sameTree: boolean;
  try {
    sameTree = withObjectReader(
      dir,
      Date.now() + 10_000,
      (reader) => reader.tree(childHead) === reader.tree(newHead),
    );
  } catch (error) {
    if (!(error instanceof GitRangeError)) throw error;
    throw new Error(`${child.repo}: cannot prove trees for ${childHead} and ${newHead}. ${error.message}`);
  }

  const frozenParent = spec.state === "FROZEN" && spec.freeze_seq !== null;
  const parentReviewBinding =
    spec.freeze_seq === null
      ? undefined
      : historicalReviewBindings(ledger, parent.task_id).get(spec.freeze_seq);
  const parentReviewFloors = frozenParent
    ? parentReviewBinding && bindingRoles(parentReviewBinding, parent.repo)
    : spec.review_floor_seq;
  const native = parentReviewFacts(ledger, parent, newHead, spec, dir);
  const evidence = () => {
    const sources = frozenParent ? closedReviewSources(ledger, frozenChild, close, closeEvent.seq, dir) : [];
    const composed = absorbedReviewCoverage(
      dir,
      { repo: parent.repo, depth: parentTask.verification_depth, settings: instance?.review?.value },
      oldHead,
      newHead,
      native.byRole,
      [
        {
          old_head: oldHead,
          new_head: newHead,
          child_base: childBase,
          child_head: childHead,
          sources,
        },
      ],
      base,
    );
    return { sources, composed };
  };
  const { sources, composed } = reviewPlan(evidence, child.repo, oldHead, newHead);
  const lockedTestUpdates =
    frozenParent && existing
      ? planLockedTestUpdates(ledger, parent, frozenChild, closeEvent, newHead, dir, sources)
      : undefined;

  const review = (composed?.reviews ?? []).map((role) => ({
    role: role.role,
    intervals: role.intervals,
    gaps: role.gaps,
  }));
  const verification = frozenParent
    ? planAbsorbedVerification(
        ledger,
        frozenChild,
        close,
        closeEvent.seq,
        parentTask.verification_depth,
        parent.base_sha,
        newHead,
        sameTree,
        dir,
        instance,
      )
    : { inherited: false, reason: "parent specification is not frozen" };
  const required = planAbsorbedRequiredEvidence(
    ledger,
    parent,
    frozenChild,
    close,
    closeEvent.seq,
    newHead,
    dir,
    instance,
    { eligible: frozenParent && sameTree, existing },
  );
  const gaps = [
    ...(frozenParent ? [] : ["The parent specification must be frozen for review coverage"]),
    ...[...native.issues].map(([seq, issue]) => issue.role + " review #" + seq + " remains unresolved"),
    ...(composed?.reviews ?? []).flatMap(absorbedReviewGaps),
  ];
  const options = `${Bun.$.escape(parent.task_id)} --repo ${Bun.$.escape(parent.repo)} --branch ${Bun.$.escape(parent.branch)}`;
  const ancestor = reviewAncestry(dir);
  const next_steps = review.flatMap(({ role, gaps }) => {
    // A clean same-tree merge can be reviewed through the attached tip without replaying the prefix.
    const starts = gaps.map(({ base: start, head }) =>
      head === newHead || (sameTree && head === childHead && ancestor(base, start)) ? start : base,
    );
    return [...new Set(starts)].map(
      (start) =>
        "Run an independent review for the role and range below. Save the original report and record its actual status (pass, blocked or incomplete) and verifiable reviewer session ID. For blocked, set --risk to L1, L2 or L3. " +
        `forge ledger review-record ${options} --role ${role} --base ${start} --head ${newHead} --status '<actual status>' --session-id '<reviewer session ID>' --report '<report>' --summary '<review summary>'`,
    );
  });
  if (!verification.inherited) {
    gaps.push(`Verification for ${parent.repo}@${newHead}: ${verification.reason}`);
    const isolated = instance && resolveVerificationForRepo(instance, child.repo).environment === "isolated";
    next_steps.push(
      `forge verify --task ${Bun.$.escape(parent.task_id)} --repo ${Bun.$.escape(parent.repo)}${isolated ? " --isolated" : ""}`,
    );
  }
  return {
    proof: {
      review,
      review_sources: sources,
      verification,
      ...(required.required_evidence?.length && { required_evidence: required.required_evidence }),
      ...(lockedTestUpdates?.length && { locked_test_updates: lockedTestUpdates }),
      gaps: [...gaps, ...required.gaps],
      next_steps: [...next_steps, ...required.next_steps],
      parent_attachment_seq: attachmentGeneration(ledger, parent),
      parent_review_floor: spec.evidence_floor_seq.review,
      // Preserve the issuing freeze's format; legacy freezes have only a scalar binding.
      ...(parentReviewFloors && { parent_review_floors: parentReviewFloors }),
      parent_verification_floor: verificationFloor(spec.evidence_floor_seq),
    },
    recheck() {
      if (verification.inherited) {
        const current = matchingAbsorptionPolicy(
          ledger.workbenchRoot,
          frozenChild,
          newHead,
          dir,
          installedInstance(ledger.workbenchRoot),
          verification.environment,
        );
        if (!current || current !== verification.policy_sha256)
          throw new Error("Verification policy changed during absorb: " + child.repo);
      }
      required.recheck();
    },
  };
}

/** Include the affected repository and exact parent range in a failed Git review proof. */
function reviewPlan<T>(plan: () => T, repo: string, from: string, to: string): T {
  try {
    return plan();
  } catch (error) {
    if (!(error instanceof ReviewGitError)) throw error;
    throw new Error(`${repo}: cannot prove review range ${from}..${to}. ${error.message}`);
  }
}
