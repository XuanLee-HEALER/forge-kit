import { join } from "node:path";
import { checkpointReviewRoles, phaseReviewWindow } from "../phase/review-window";
import { boundAbsorptions } from "../absorb-facts/absorb-evidence-bindings";
import { absorbedReviewCoverage, absorbedReviewGaps } from "../absorb-facts/absorb-review-graph";
import { readAbsorbedReviewSources } from "../absorb-facts/absorb-review-sources";
import type { ReviewRole } from "../../workbench/config";
import { isOid } from "../../git/git";
import type { ReviewSettings } from "../../workbench/instance";
import { requiredReviewRoles, reviewTriggerSummary } from "../review-facts/review-policy";
import {
  compareReviewTrees,
  reviewAncestry,
  reviewBaseline,
  reviewCoverageGap,
  ReviewGitError,
  type ReviewRange,
} from "../review-facts/review-range";
import { minimumReviewFloor } from "../spec/spec-state";
import { readReviewReceipt, type ReviewReceipt } from "../review-facts/review-receipt";
import {
  applicableReviewWaivers,
  readEffectiveReviewWaivers,
  type AppliedReviewWaiver,
} from "../review-facts/risk-waivers-read";
import type { TaskReadAccess, TaskRepoRecord, TaskSpecState, VerificationDepth } from "../base/types";

interface AttachedReview extends ReviewRange {
  role: string;
  attachedBase: string | null;
}

interface ReviewReadiness {
  roles: string[];
  requiredRoles?: ReviewRole[];
  waivers: AppliedReviewWaiver[];
  failed: boolean;
  missing?: string;
}

/** Evaluate the required review coverage and retain the waivers applied by this check. */
export function checkReviewReadiness(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  head: string,
  spec: TaskSpecState,
  depth: VerificationDepth,
  settings: ReviewSettings | undefined,
  dir = join(ledger.workbenchRoot, attachment.repo),
): ReviewReadiness {
  const { task_id, repo, branch, base_sha } = attachment;
  const recordedRoles = new Set<string>();
  const unresolvedIssues = new Map<number, ReviewReceipt & { attachedBase: string | null }>();
  const waivers: AppliedReviewWaiver[] = [];
  const target = `${repo}:${branch}@${head.slice(0, 8)}`;
  const required = `Independent review evidence required for the nonempty task baseline-to-HEAD diff at the current freeze for ${target}`;
  if (spec.state !== "FROZEN" || spec.freeze_seq === null || !isOid(head))
    return { roles: [], waivers, failed: false, missing: required };
  if (!base_sha)
    return {
      roles: [],
      waivers,
      failed: false,
      missing: `review baseline missing: forge ledger attach ${task_id} --repo ${repo} --branch ${branch} --base <original-start-sha>`,
    };

  let coverageMissing: string | undefined;
  let requiredRoles: ReviewRole[] | undefined;
  try {
    const ancestor = reviewAncestry(dir);
    const phaseWindow = phaseReviewWindow(ledger, attachment);
    const phaseFloor = phaseWindow?.review_floor_seq;
    const facts = parentReviewFacts(
      ledger,
      attachment,
      head,
      spec,
      dir,
      ancestor,
      unresolvedIssues,
      recordedRoles,
      waivers,
      phaseFloor,
    );
    const { byRole } = facts;
    const phaseBase = phaseWindow?.effective_base_sha;
    const base = phaseBase ?? facts.base;

    if (!ancestor(facts.base, head) || !ancestor(base, head)) {
      coverageMissing = required + ". The task baseline is not an ancestor of delivery HEAD";
    } else {
      const trees = compareReviewTrees(dir, base, head);
      if (trees === "unavailable")
        throw new ReviewGitError("Cannot inspect task baseline or delivery HEAD tree");
      const policy = requiredReviewRoles(settings, depth, repo, dir, base, head, trees === "changed");
      requiredRoles = [...policy.keys()];
      const absorbed =
        trees === "changed" &&
        boundAbsorptions(ledger, attachment, spec, "review").filter(
          (binding) => phaseFloor === undefined || binding.seq >= phaseFloor,
        );
      const composed =
        absorbed &&
        absorbed.length &&
        absorbedReviewCoverage(
          dir,
          { repo, settings, depth },
          base,
          head,
          byRole,
          absorbed.map((binding) => ({
            ...binding.proof,
            sources: readAbsorbedReviewSources(ledger, binding),
          })),
          facts.base,
        );
      if (composed) {
        requiredRoles = composed.requiredRoles;
        const gaps = composed.reviews.flatMap((review) => {
          const gaps = absorbedReviewGaps(review);
          if (!gaps.length) recordedRoles.add(review.role);
          return gaps;
        });
        if (gaps.length) coverageMissing = [required, ...gaps].join(". ");
      } else if (base === head && phaseWindow && base !== facts.base) {
        requiredRoles = [];
        for (const role of checkpointReviewRoles(ledger, attachment, phaseWindow)) recordedRoles.add(role);
      } else if (trees === "equal") {
        coverageMissing = required + ". The task baseline and delivery HEAD trees are identical";
      } else if (policy.size) {
        const gaps = [];
        for (const [role, paths] of policy) {
          const gap = reviewCoverageGap(byRole.get(role) ?? [], base, head, ancestor);
          if (gap) gaps.push(`${role} ${gap}${reviewTriggerSummary(paths)}`);
        }
        if (gaps.length) coverageMissing = [required, ...gaps].join(". ");
      } else {
        const gaps: string[] = [];
        // Check roles with a passing or waived receipt at HEAD first.
        const orderedRoles = [...byRole].sort(
          ([a], [b]) => Number(recordedRoles.has(b)) - Number(recordedRoles.has(a)),
        );
        for (const [role, ranges] of orderedRoles) {
          const gap = reviewCoverageGap(ranges, base, head, ancestor);
          if (!gap) {
            gaps.length = 0;
            break;
          }
          gaps.push(`${role} ${gap}`);
        }
        if (!byRole.size || gaps.length) coverageMissing = [required, ...gaps].join(". ");
      }
    }
  } catch (error) {
    if (!(error instanceof ReviewGitError)) throw error;
    coverageMissing = `${required}. Git evidence unavailable. ${error.message}`;
  }

  if (unresolvedIssues.size) {
    const issuesByRole = new Map<string, string[]>();
    for (const [seq, { role }] of unresolvedIssues) {
      const refs = issuesByRole.get(role) ?? [];
      refs.push(`#${seq}`);
      issuesByRole.set(role, refs);
    }
    const details = [...issuesByRole].map(([role, refs]) => `${role} (${refs.join(", ")})`).join(", ");
    const failure = `latest review failed (${details}) for ${target}`;
    return {
      roles: [...recordedRoles],
      requiredRoles,
      waivers,
      failed: true,
      missing: coverageMissing ? failure + "\n" + coverageMissing : failure,
    };
  }
  return { roles: [...recordedRoles], requiredRoles, waivers, failed: false, missing: coverageMissing };
}

/** Resolve native parent passes and issue dispositions using the original readiness rules. */
export function parentReviewFacts(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  head: string,
  spec: TaskSpecState,
  dir: string,
  ancestor = reviewAncestry(dir),
  unresolvedIssues = new Map<number, ReviewReceipt & { attachedBase: string | null }>(),
  roles = new Set<string>(),
  waivers?: AppliedReviewWaiver[],
  phaseFloor?: number,
) {
  const { task_id, repo, branch, base_sha } = attachment;
  const floor = minimumReviewFloor(spec);
  if (spec.state !== "FROZEN" || spec.freeze_seq === null || !base_sha)
    return { base: base_sha ?? "", issues: unresolvedIssues, byRole: new Map<string, ReviewRange[]>() };
  const events = ledger.db
    .query<
      {
        seq: number;
        sha: string | null;
        event_type: string;
        actor: string;
        payload_json: string;
      },
      [string, string, string, number]
    >(
      `SELECT seq, sha, event_type, actor, payload_json FROM events
     WHERE task_id = ? AND canonical_repo(repo) = canonical_repo(?) AND branch = ?
       AND (event_type IN ('REPO_ATTACHED','REPO_DETACHED') OR (event_type = 'EVIDENCE_CAPTURED' AND seq >= ?
         AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.kind') = 'review'
           AND json_extract(payload_json, '$.source') = 'subagent' END))
     ORDER BY seq`,
    )
    .all(task_id, repo, branch, floor);
  const issues = unresolvedIssues;
  const passes: (AttachedReview & { seq: number; summary: string })[] = [];
  const byRole = new Map<string, ReviewRange[]>();
  let attachedBase: string | null | undefined;
  for (const ev of events) {
    if (ev.event_type === "REPO_DETACHED") {
      attachedBase = undefined;
      if (phaseFloor !== undefined) {
        passes.length = 0;
        issues.clear();
        byRole.clear();
      }
      continue;
    }
    if (ev.event_type === "REPO_ATTACHED") {
      if (phaseFloor !== undefined) {
        passes.length = 0;
        issues.clear();
        byRole.clear();
      }
      attachedBase = (JSON.parse(ev.payload_json) as { base_sha?: string }).base_sha ?? null;
      continue;
    }
    if (attachedBase === undefined) continue;
    const review = readReviewReceipt(ev, spec, ledger);
    if (!review) continue;
    const range = { role: review.role, base: review.base, head: review.head, attachedBase };
    if (review.status === "pass") {
      passes.push({ ...range, seq: ev.seq, summary: review.summary });
    } else issues.set(ev.seq, { ...review, attachedBase });
    if (!byRole.has(range.role)) byRole.set(range.role, []);
  }

  const base = reviewBaseline(dir, base_sha);
  const baselines = new Map([[base_sha, base]]);
  function applies(range: AttachedReview) {
    if (
      !range.attachedBase ||
      range.base === range.head ||
      !ancestor(range.head, head) ||
      !ancestor(base, range.base) ||
      !ancestor(range.base, range.head)
    )
      return false;
    const original = baselines.get(range.attachedBase) ?? reviewBaseline(dir, range.attachedBase);
    baselines.set(range.attachedBase, original);
    return ancestor(original, range.base);
  }

  for (const pass of passes) {
    if (!applies(pass)) continue;
    const contributes = phaseFloor === undefined || pass.seq >= phaseFloor;
    if (contributes && pass.head === head) roles.add(pass.role);
    const ranges = byRole.get(pass.role)!;
    if (contributes) ranges.push(pass);
    for (const [, reference] of pass.summary.matchAll(/(?:\bseq\s+|#)([1-9]\d*)\b/gi)) {
      const seq = Number(reference);
      const issue = issues.get(seq);
      if (!issue || seq >= pass.seq || issue.role !== pass.role || !ancestor(issue.head, pass.head)) continue;
      if (
        !ancestor(pass.base, issue.base) &&
        !(issue.status === "blocked" && ancestor(issue.head, pass.base))
      )
        continue;
      if (
        contributes &&
        issue.status === "blocked" &&
        (phaseFloor === undefined || seq >= phaseFloor) &&
        applies(issue)
      )
        ranges.push(issue);
      issues.delete(seq);
    }
  }

  waivers?.push(...readEffectiveReviewWaivers(ledger, attachment, spec));
  for (const [seq] of applicableReviewWaivers(ledger, attachment, spec, head, issues)) {
    const issue = issues.get(seq)!;
    if ((phaseFloor === undefined || seq >= phaseFloor) && applies(issue)) {
      byRole.get(issue.role)!.push(issue);
      if (issue.head === head) roles.add(issue.role);
    }
    issues.delete(seq);
  }

  return { base, issues, byRole };
}
