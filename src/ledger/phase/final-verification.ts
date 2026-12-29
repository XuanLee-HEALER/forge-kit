import { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import { readGitBranchHead } from "../../git/range-changes";
import type { TaskReadAccess, TaskRepoRecord, TaskSpecState } from "../base/types";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { getSpecState } from "../spec/spec-state";
import { finalVerificationWitness } from "./verification-witness";

/** Explain the non-waivable final verification requirement for a task or attachment. */
export function missingFinalVerification(taskId: string, attachment?: TaskRepoRecord) {
  const target = attachment ? ` for ${attachment.repo}:${attachment.branch}` : "";
  return `Missing final full verification${target}; run forge verify --task ${taskId} --mode all`;
}

/** Require a real full receipt at the live attached branch under the current freeze. */
export function finalVerificationGap(
  ledger: TaskReadAccess,
  taskId: string,
  attachments: TaskRepoRecord[],
  head: string,
  spec: TaskSpecState,
): string | undefined {
  if (attachments.length !== 1) return missingFinalVerification(taskId);
  const [attachment] = attachments;
  try {
    const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
    if (
      readGitBranchHead(dir, attachment.branch) === head &&
      spec.state === "FROZEN" &&
      !spec.drift_detected &&
      finalVerificationWitness(ledger, taskId, attachment, dir, head, spec.freeze_seq) !== undefined &&
      readGitBranchHead(dir, attachment.branch) === head
    ) {
      const config = resolveInstance(ledger.workbenchRoot);
      for (const profile of resolveVerificationForRepo(config, attachment.repo).required_profiles) {
        if (
          finalVerificationWitness(ledger, taskId, attachment, dir, head, spec.freeze_seq, profile) ===
          undefined
        )
          return missingFinalVerification(taskId, attachment) + ` --profile ${profile}`;
      }
      return;
    }
  } catch {
    // Unavailable Git or verification inputs cannot establish the required receipt.
  }
  return missingFinalVerification(taskId, attachment);
}

/** Check an investigation attachment's full witness without changing its unchecked close snapshot. */
export function investigationFinalVerificationGap(
  ledger: TaskReadAccess,
  taskId: string,
  attachment: TaskRepoRecord,
): string | undefined {
  try {
    const { dir, registered } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
    const head = readGitBranchHead(dir, attachment.branch);
    const spec = getSpecState(ledger, taskId, {
      closing: true,
      delivery: { repo: attachment.repo, head_sha: head, checkoutDir: registered ? dir : undefined },
    });
    return finalVerificationGap(ledger, taskId, [attachment], head, spec);
  } catch {
    return missingFinalVerification(taskId, attachment);
  }
}
