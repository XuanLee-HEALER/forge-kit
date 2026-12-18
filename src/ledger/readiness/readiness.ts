import { existsSync } from "../../shared/read-observer";
import { join } from "node:path";
import { canonicalRepoPath, loadShipPolicy } from "../../workbench/config";
import type { WaiverReceipt } from "../review/baseline-waivers-read";
import { childReadinessGaps } from "../absorb/children";
import type { TaskQueryReader } from "../read-queries";
import { readinessContext, type ReadinessParams } from "./readiness-context";
import { collectEvidence, summarizeBranches } from "./readiness-evidence";
import {
  checkBlockers,
  checkDeploymentCi,
  checkEndpoint,
  checkRequiredEvidence,
  checkSpecification,
  checkVerification,
  type Gaps,
  type RequiredEvidenceResult,
} from "./readiness-gaps";
import { checkReviewReadiness } from "../review/review-readiness";

/** Read the production CI requirement only for the production endpoint with an installed ship policy. */
export function requiresProductionCi(root: string, endpoint: string) {
  return (
    endpoint === "prod" &&
    existsSync(join(root, ".workbench/ship-policy.yaml")) &&
    loadShipPolicy(root).policy.require_ci_green_for_prod
  );
}

/** Evaluate the requested task revision and return its gaps, review status, and admissible waivers in gate order. */
export function checkReadiness(ledger: TaskQueryReader, params: ReadinessParams, closing: boolean) {
  return inspectReadiness(ledger, params, closing).result;
}

/** Inspect the same readiness evaluation with its individual gate results and binding context. */
export function inspectReadiness(ledger: TaskQueryReader, params: ReadinessParams, closing: boolean) {
  const task = ledger.getTask(params.task_id);
  if (!task) {
    return {
      result: {
        ready: false,
        missing: [`Task ${params.task_id} not found`],
        hasExplicitFailure: false,
        recordedReviewRoles: [],
        required_review_roles: undefined,
        baseline_waivers: [] as WaiverReceipt[],
        required_evidence: [] as RequiredEvidenceResult[],
      },
    };
  }

  const blockers: Gaps = { missing: [], hasExplicitFailure: false };
  checkBlockers(ledger, params, blockers);
  blockers.missing.push(...childReadinessGaps(ledger, params.task_id));
  params = { ...params, repo: canonicalRepoPath(ledger.workbenchRoot, params.repo) };
  const ctx = readinessContext(ledger, params, task, closing);
  const { attachments, specState, instance, policyCheckout, waiverBinding } = ctx;
  const specification: Gaps = { missing: [], hasExplicitFailure: false };
  checkSpecification(ctx, specification);
  const review =
    attachments.length === 1
      ? checkReviewReadiness(
          ledger,
          attachments[0],
          params.head_sha,
          specState,
          task.verification_depth,
          instance?.review?.value,
          policyCheckout,
        )
      : {
          roles: [],
          requiredRoles: undefined,
          waivers: [],
          failed: false,
          missing: "Specify one attached branch to verify delivery evidence",
        };
  const { byBranch, latestRequired, manualFailure } = collectEvidence(ctx);
  const summary = summarizeBranches(byBranch, attachments);
  const verification: Gaps = { missing: [], hasExplicitFailure: false };
  checkVerification(ctx, byBranch, summary, verification);
  checkDeploymentCi(ctx, summary, verification);
  if (manualFailure) {
    verification.missing.push(manualFailure);
    verification.hasExplicitFailure = true;
  }
  const requirements: Gaps = { missing: [], hasExplicitFailure: false };
  const required_evidence = checkRequiredEvidence(ctx, latestRequired, requirements);
  const endpoint: Gaps = { missing: [], hasExplicitFailure: false };
  checkEndpoint(ctx, summary.latestEndpointStatus, endpoint);
  const baselineWaivers = waiverBinding ? (byBranch.get(waiverBinding.branch)?.baselineWaivers ?? []) : [];

  const missing = [
    ...blockers.missing,
    ...specification.missing,
    ...verification.missing,
    ...(review.missing ? [review.missing] : []),
    ...requirements.missing,
    ...endpoint.missing,
  ];
  const hasExplicitFailure =
    specification.hasExplicitFailure ||
    verification.hasExplicitFailure ||
    review.failed ||
    requirements.hasExplicitFailure ||
    endpoint.hasExplicitFailure;
  return {
    result: {
      ready: missing.length === 0,
      missing,
      hasExplicitFailure,
      recordedReviewRoles: review.roles,
      required_review_roles: review.requiredRoles,
      baseline_waivers: missing.length === 0 ? baselineWaivers : [],
      required_evidence,
    },
    context: ctx,
    endpoint,
    baselineWaivers,
    hasFullReceipt: summary.hasFullReceipt,
    specification,
    review,
    verification: {
      missing: [...verification.missing, ...requirements.missing],
      hasExplicitFailure: verification.hasExplicitFailure || requirements.hasExplicitFailure,
    },
  };
}
