import { readinessContext, type Context } from "./readiness-context";
import { collectEvidence, summarizeBranches } from "./readiness-evidence";
import type { Gaps } from "./readiness-gaps";

/** Recheck each mandatory named plan against the exact candidate using its own full tool evidence. */
export function checkRequiredProfiles(ctx: Context, verification: Gaps, closing: boolean) {
  const { ledger, params, task, attachments, waiverBinding } = ctx;
  return (ctx.verification?.required_profiles ?? []).map((profile) => {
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
}
