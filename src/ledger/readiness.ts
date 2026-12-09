import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalRepoPath, loadShipPolicy } from "../workbench/config";
import type { WaiverReceipt } from "./baseline-waivers";
import type { TaskReader } from "./queries";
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
import { checkReviewReadiness } from "./review-readiness";

export type { ReadinessParams } from "./readiness-context";
export type { RequiredEvidenceResult } from "./readiness-gaps";

/** Read the production CI requirement only for the production endpoint with an installed ship policy. */
export function requiresProductionCi(root: string, endpoint: string) {
  return (
    endpoint === "prod" &&
    existsSync(join(root, ".workbench/ship-policy.yaml")) &&
    loadShipPolicy(root).policy.require_ci_green_for_prod
  );
}

/** Evaluate the requested task revision and return its gaps, review status, and admissible waivers in gate order. */
export function checkReadiness(ledger: TaskReader, params: ReadinessParams, closing: boolean) {
  const task = ledger.getTask(params.task_id);
  if (!task) {
    return {
      ready: false,
      missing: [`Task ${params.task_id} not found`],
      hasExplicitFailure: false,
      recordedReviewRoles: [],
      required_review_roles: undefined,
      baseline_waivers: [] as WaiverReceipt[],
      required_evidence: [] as RequiredEvidenceResult[],
    };
  }

  const result: Gaps = { missing: [], hasExplicitFailure: false };
  checkBlockers(ledger, params, result);
  params = { ...params, repo: canonicalRepoPath(ledger.workbenchRoot, params.repo) };
  const ctx = readinessContext(ledger, params, task, closing);
  const { attachments, specState, instance, policyCheckout, waiverBinding } = ctx;
  checkSpecification(ctx, result);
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
          failed: false,
          missing: "Specify one attached branch to verify delivery evidence",
        };
  const { byBranch, latestRequired } = collectEvidence(ctx);
  const summary = summarizeBranches(byBranch, attachments);
  checkVerification(ctx, byBranch, summary, result);
  checkDeploymentCi(ctx, summary, result);
  if (review.missing) result.missing.push(review.missing);
  result.hasExplicitFailure ||= review.failed;
  const required_evidence = checkRequiredEvidence(ctx, latestRequired, result);
  checkEndpoint(ctx, summary.latestEndpointStatus, result);
  const { missing, hasExplicitFailure } = result;
  return {
    ready: missing.length === 0,
    missing,
    hasExplicitFailure,
    recordedReviewRoles: review.roles,
    required_review_roles: review.requiredRoles,
    baseline_waivers:
      missing.length === 0 && waiverBinding
        ? (byBranch.get(waiverBinding.branch)?.baselineWaivers ?? [])
        : [],
    required_evidence,
  };
}
