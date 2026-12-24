import { waiverForEvidence } from "../review-facts/baseline-waivers-read";
import type { TaskQueryReader } from "../base/read-queries";
import type { Context, ReadinessParams } from "./readiness-context";
import type { BranchEvidence, EvidenceResult, Summary } from "./readiness-evidence";
import { isRolloutEndpoint } from "../base/types";

export type Gaps = { missing: string[]; hasExplicitFailure: boolean };

/** Preserve values as single shell arguments in suggested commands. */
const shellQuote = (value: string) =>
  /^[A-Za-z0-9._/-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
/** Bind leading-dash values to their option so the command parser treats them as values. */
const shellOption = (name: string, value: string) =>
  name + (value.startsWith("-") ? "=" : " ") + shellQuote(value);

export interface RequiredEvidenceResult {
  repo: string;
  branch: string | null;
  head: string;
  kind: string;
  status: "pass" | "missing" | "fail" | "waived";
  receipt_seq?: number;
  receipt_status?: EvidenceResult["status"];
  receipt_source?: EvidenceResult["source"];
  child_id?: string;
  advancement_seq?: number;
  waiver_id?: string;
}

/** Append one ordered diagnostic for the open blockers on the task. */
export function checkBlockers(
  ledger: TaskQueryReader,
  params: Pick<ReadinessParams, "task_id">,
  result: Gaps,
) {
  const openIds: string[] = [];
  for (const blocker of ledger.getTaskBlockers(params.task_id))
    if (blocker.status === "OPEN") openIds.push(blocker.blocker_id);
  if (openIds.length > 0) result.missing.push(`${openIds.length} open blocker(s): ${openIds.join(", ")}`);
}

/** Append missing freeze, amendment, and drift diagnostics in specification gate order. */
export function checkSpecification({ specState, requireFullVerification, params }: Context, result: Gaps) {
  if (requireFullVerification && specState.state === "NONE")
    result.missing.push("A confirmed frozen specification is required for delivery");
  if (specState.drifted_locked_tests.length) {
    result.hasExplicitFailure = true;
    result.missing.push(
      "冻结测试文件发生漂移 (" +
        specState.drifted_locked_tests.join(", ") +
        ")，请恢复测试文件或执行 forge ledger amend " +
        params.task_id +
        " --scope test_spec --reason <原因> 后重新运行 forge ledger freeze " +
        params.task_id,
    );
  }
  if (specState.state === "AMENDED") {
    result.missing.push(
      `spec is in AMENDED state (scope=${specState.amend_scope ?? "unknown"}); finish revisions and run \`forge ledger freeze ${params.task_id}\` before delivery`,
    );
  } else if (specState.state === "FROZEN" && specState.drifted_files.length > 0) {
    result.hasExplicitFailure = true;
    result.missing.push(
      `frozen spec drifted on disk (${specState.drifted_files.join(", ")}); restore files or run \`forge ledger amend ${params.task_id} --scope ... --reason "..."\` then re-freeze`,
    );
  }
}

/** Report explicit verification failures and missing checks for the applicable workflow depth. */
export function checkVerification(
  { task, params, requireFullVerification, waiverBinding, verification }: Context,
  byBranch: Map<string | null, BranchEvidence>,
  summary: Summary,
  result: Gaps,
) {
  const { failedKinds, passingKinds, hasPassingVerify, hasPassingExecVerify, hasFullReceipt } = summary;
  if (failedKinds.size > 0) {
    result.hasExplicitFailure = true;
    result.missing.push(
      `latest ${[...failedKinds].join("/")} failed for ${params.repo}@${params.head_sha.slice(0, 8)}`,
    );
  }
  if (requireFullVerification) {
    if (!hasFullReceipt) {
      result.missing.push(
        `Missing completed verification for the configured environment and stages; run forge verify --task ${params.task_id} --repo ${Bun.$.escape(params.repo)}${verification?.environment === "isolated" ? " --isolated" : ""}`,
      );
      const evidence = waiverBinding && byBranch.get(waiverBinding.branch);
      if (evidence && evidence.absorptionVerificationGap)
        result.missing.push(
          `Verification for ${params.repo}@${params.head_sha}: ${evidence.absorptionVerificationGap}`,
        );
      if (evidence && evidence.unexecutedStages?.length)
        result.missing.push(
          "Required verification stages not executed: " + evidence.unexecutedStages.join(", "),
        );
      if (evidence && evidence.needsTargetedTest)
        result.missing.push(
          `Baseline waiver requires a passing targeted test; run forge verify --task ${params.task_id} --repo ${Bun.$.escape(params.repo)} --kind test -- <command>`,
        );
    }
  } else if (failedKinds.size === 0 && task.verification_depth === "full") {
    if (!passingKinds.has("lint")) {
      result.missing.push(
        `full verification requires passing static check (lint) evidence for ${params.repo}@${params.head_sha.slice(0, 8)}`,
      );
    }
    if (!hasPassingExecVerify) {
      result.missing.push(
        `no passing build/test/hurl evidence recorded for ${params.repo}@${params.head_sha.slice(0, 8)}`,
      );
    }
  } else if (failedKinds.size === 0 && !hasPassingVerify) {
    result.missing.push(
      `no passing build/test/lint/hurl evidence recorded for ${params.repo}@${params.head_sha.slice(0, 8)}`,
    );
  }
}

/** Append the configured production CI evidence gap when the endpoint requires it. */
export function checkDeploymentCi(
  { params, requireFullVerification }: Context,
  { passingKinds, hasFullReceipt }: Summary,
  result: Gaps,
) {
  if (params.requireDeploymentCi) {
    if (requireFullVerification && !hasFullReceipt)
      result.missing.push(
        "Production CI requires passing configured verification for " + params.repo + "@" + params.head_sha,
      );
    if (
      !requireFullVerification &&
      !(passingKinds.has("lint") && (passingKinds.has("test") || passingKinds.has("hurl")))
    )
      result.missing.push(
        "Production CI requires passing configured verification or static and executed test receipts for " +
          params.repo +
          "@" +
          params.head_sha,
      );
  }
}

/** Bind a missing required receipt to the exact version and mount in the suggested command. */
export function requiredEvidenceHint(params: ReadinessParams, branch: string, kind: string) {
  return `forge ledger record ${shellQuote(params.task_id)} ${shellOption("--repo", params.repo)} ${shellOption("--branch", branch)} --sha ${shellQuote(params.head_sha)} --kind ${shellQuote(kind)} --status pass --summary '<验收结果>'`;
}

/** Resolve each required receipt or admissible waiver and append gaps in configuration order. */
export function checkRequiredEvidence(
  { params, requiredKinds, waiverBinding, specState, getWaivers }: Context,
  latestRequired: Map<string, EvidenceResult>,
  result: Gaps,
) {
  const required_evidence: RequiredEvidenceResult[] = [];
  for (const kind of requiredKinds) {
    const receipt = latestRequired.get(kind);
    const branch = waiverBinding ? waiverBinding.branch : null;
    const waiver =
      receipt?.status !== "pass" &&
      waiverBinding &&
      specState.state === "FROZEN" &&
      waiverForEvidence(getWaivers(), waiverBinding, kind);
    const status = waiver ? "waived" : (receipt?.status ?? "missing");
    required_evidence.push({
      repo: params.repo,
      branch,
      head: params.head_sha,
      kind,
      status,
      ...(receipt && { receipt_seq: receipt.seq, receipt_status: receipt.status }),
      ...(receipt?.source && { receipt_source: receipt.source }),
      ...(receipt?.child_id && { child_id: receipt.child_id }),
      ...(receipt?.advancement_seq && { advancement_seq: receipt.advancement_seq }),
      ...(waiver && { waiver_id: waiver.waiver_id }),
    });
    if (status === "missing" || status === "fail") {
      result.hasExplicitFailure ||= status === "fail";
      const gap =
        status === "fail"
          ? `Latest required evidence "${kind}" failed`
          : `Missing required evidence "${kind}"`;
      const hint = branch
        ? "; run " + requiredEvidenceHint(params, branch, kind)
        : "; specify one attached branch";
      result.missing.push(`${gap} for ${params.repo}@${params.head_sha}${hint}`);
    }
  }

  return required_evidence;
}

/** Append the configured endpoint gap, including the matching PR synchronization hint if applicable. */
export function checkEndpoint(
  { params, task, currentWorkflow, attachments }: Context,
  latestEndpointStatus: string | undefined,
  result: Gaps,
) {
  if (
    params.checkEndpoint &&
    (task.endpoint === "pr" || task.endpoint === "fat" || isRolloutEndpoint(task.endpoint))
  ) {
    const syncPr = `forge ledger pr-sync ${params.task_id} --repo ${params.repo}`;
    const prHint =
      task.endpoint !== "pr"
        ? ""
        : currentWorkflow
          ? `; after the PR is merged into remote main, run ${syncPr} --branch ${attachments.length === 1 ? Bun.$.escape(attachments[0].branch) : "<attached-branch>"} --pr <number-or-url> to verify the merged revision. After local branch deletion, the recorded head must remain reachable from the origin feature or default-branch tracking ref`
          : `; run ${syncPr} to verify the remote PR head`;
    if (latestEndpointStatus === "fail") {
      result.hasExplicitFailure = true;
      result.missing.push(
        `latest ${task.endpoint} delivery verification failed for ${params.repo}@${params.head_sha.slice(0, 8)}` +
          (currentWorkflow ? prHint : ""),
      );
    } else if (latestEndpointStatus !== "pass") {
      result.missing.push(
        `endpoint "${task.endpoint}" requires recorded ${task.endpoint} delivery evidence for ${params.repo}@${params.head_sha.slice(0, 8)}` +
          prHint,
      );
    }
  }
}
