import { existsSync } from "../../shared/read-observer";
import { join } from "node:path";
import { canonicalRepoPath, loadShipPolicy } from "../../workbench/config";
import type { WaiverReceipt } from "../review-facts/baseline-waivers-read";
import { recordAbsorbedRequiredEvidence } from "./absorb-required-evidence";
import { childReadinessGaps } from "../child-facts/children";
import { childHistoryGap } from "../child-facts/child-history";
import type { TaskQueryReader } from "../base/read-queries";
import { readinessContext, type ReadinessParams } from "./readiness-context";
import { collectEvidence, recordAbsorbedVerification, summarizeBranches } from "./readiness-evidence";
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
import type { EvidenceAdvancement, EvidenceMeasurement } from "../advancement-facts/projection";
import { applyAdvancements } from "./advancements";
import { checkReviewReadiness } from "../review-evaluation/review-readiness";
import type { EvidenceSourceRecord } from "./evidence-sources";
import { finalVerificationGap } from "../phase/final-verification";
import { phaseEnabled } from "../phase/phase-enabled";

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
        evidence_advancements: undefined as EvidenceAdvancement[] | undefined,
        evidence_measurements: undefined as EvidenceMeasurement[] | undefined,
        evidence_sources: undefined as EvidenceSourceRecord[] | undefined,
      },
    };
  }

  const blockers: Gaps = { missing: [], hasExplicitFailure: false };
  checkBlockers(ledger, params, blockers);
  blockers.missing.push(...childReadinessGaps(ledger, params.task_id));
  params = { ...params, repo: canonicalRepoPath(ledger.workbenchRoot, params.repo) };
  const ctx = readinessContext(ledger, params, task, closing);
  const { attachments, specState, instance, policyCheckout, waiverBinding } = ctx;
  if (attachments.length === 1) {
    const gap = childHistoryGap(ledger, task, attachments[0], params.head_sha);
    if (gap) blockers.missing.push(gap);
  }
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
  const evidence = collectEvidence(ctx);
  const evidence_advancements = applyAdvancements(ctx, evidence);
  const { byBranch, latestRequired, manualFailure } = evidence;
  recordAbsorbedVerification(ctx, byBranch);
  recordAbsorbedRequiredEvidence(ctx, latestRequired);
  const evidence_measurements =
    evidence_advancements && waiverBinding
      ? exactMeasurements(waiverBinding.branch, params, byBranch, latestRequired)
      : undefined;
  const summary = summarizeBranches(byBranch, attachments);
  const verification: Gaps = { missing: [], hasExplicitFailure: false };
  checkVerification(ctx, byBranch, summary, verification);
  const required_profiles = (ctx.verification?.required_profiles ?? []).map((profile) => {
    const profileContext = readinessContext(ledger, params, task, closing, profile);
    const profileEvidence = collectEvidence(profileContext);
    const summary = summarizeBranches(profileEvidence.byBranch, attachments);
    const receipt = waiverBinding && profileEvidence.byBranch.get(waiverBinding.branch)?.verificationReceipt;
    const status = summary.failedKinds.size
      ? ("fail" as const)
      : summary.hasFullReceipt
        ? ("pass" as const)
        : ("missing" as const);
    if (status !== "pass") {
      verification.hasExplicitFailure ||= status === "fail";
      verification.missing.push(
        `Missing or invalid completed verification for profile "${profile}"; run forge verify --task ${params.task_id} --repo ${Bun.$.escape(params.repo)} --profile ${Bun.$.escape(profile)} --mode all`,
      );
    }
    return { profile, status, ...(receipt && { receipt_seq: receipt.seq }) };
  });
  const profilesPassed = required_profiles.every((entry) => entry.status === "pass");
  const finalFullGap = phaseEnabled(ledger, params.task_id)
    ? finalVerificationGap(ledger, params.task_id, attachments, params.head_sha, specState)
    : undefined;
  if (finalFullGap) verification.missing.push(finalFullGap);
  checkDeploymentCi(ctx, summary, verification);
  if (manualFailure) {
    verification.missing.push(manualFailure);
    verification.hasExplicitFailure = true;
  }
  const requirements: Gaps = { missing: [], hasExplicitFailure: false };
  const required_evidence = checkRequiredEvidence(ctx, latestRequired, requirements);
  const evidence_sources = waiverBinding
    ? acceptedSources(waiverBinding.branch, params, byBranch, latestRequired)
    : [];
  if (waiverBinding) {
    for (const entry of required_profiles)
      if (entry.status === "pass" && entry.receipt_seq !== undefined)
        evidence_sources.push({
          repo: params.repo,
          branch: waiverBinding.branch,
          head: params.head_sha,
          kind: "verify",
          verification_profile: entry.profile,
          receipt_seq: entry.receipt_seq,
          source: "direct",
        });
  }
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
      ...(required_profiles.length && { required_profiles }),
      ...(evidence_advancements && { evidence_advancements }),
      ...(evidence_measurements?.length && { evidence_measurements }),
      ...(evidence_sources.length && { evidence_sources }),
    },
    context: ctx,
    endpoint,
    baselineWaivers,
    hasFullReceipt: summary.hasFullReceipt && profilesPassed && !finalFullGap,
    finalFullGap,
    hasWaivableVerificationFailure:
      !!waiverBinding && !!byBranch.get(waiverBinding.branch)?.hasWaivableVerificationFailure,
    specification,
    review,
    verification: {
      missing: [...verification.missing, ...requirements.missing],
      hasExplicitFailure: verification.hasExplicitFailure || requirements.hasExplicitFailure,
    },
  };
}

/** Describe exact receipts alongside advancements without treating waivers or inherited passes as measured. */
function exactMeasurements(
  branch: string,
  params: ReadinessParams,
  byBranch: ReturnType<typeof collectEvidence>["byBranch"],
  required: ReturnType<typeof collectEvidence>["latestRequired"],
): EvidenceMeasurement[] {
  const measurements: EvidenceMeasurement[] = [];
  const identify = (kind: string) => ({ repo: params.repo, branch, sha: params.head_sha, kind });
  const verification = byBranch.get(branch);
  const receipt = verification?.verificationReceipt;
  if (receipt && !verification?.baselineWaivers?.length)
    measurements.push({ ...identify("verify"), ...receipt });
  for (const [kind, requirement] of required) {
    if (!requirement.source && (kind !== "verify" || requirement.seq !== receipt?.seq))
      measurements.push({ ...identify(kind), seq: requirement.seq, status: requirement.status });
  }
  return measurements;
}

/** Project only passes that decide their respective gate, ordered by gate and configuration. */
function acceptedSources(
  branch: string,
  params: ReadinessParams,
  byBranch: ReturnType<typeof collectEvidence>["byBranch"],
  required: ReturnType<typeof collectEvidence>["latestRequired"],
): EvidenceSourceRecord[] {
  const sources: EvidenceSourceRecord[] = [];
  const identity = { repo: params.repo, branch, head: params.head_sha };
  const verification = byBranch.get(branch);
  if (verification?.carriedVerification) sources.push(verification.carriedVerification);
  else if (verification?.verificationReceipt?.status === "pass")
    sources.push({
      ...identity,
      kind: "verify",
      receipt_seq: verification.verificationReceipt.seq,
      source: "direct",
    });
  for (const [kind, receipt] of required) {
    if (receipt.status !== "pass") continue;
    const receipt_seq = receipt.root_receipt_seq ?? receipt.seq;
    if (sources.some((record) => record.kind === kind && record.receipt_seq === receipt_seq)) continue;
    const advancement_seq = receipt.source === "advanced" ? receipt.seq : receipt.advancement_seq;
    sources.push({
      ...identity,
      kind,
      receipt_seq,
      source: receipt.source ?? "direct",
      ...(receipt.child_id && { child_id: receipt.child_id }),
      ...(advancement_seq && { advancement_seq }),
    });
  }
  return sources;
}
