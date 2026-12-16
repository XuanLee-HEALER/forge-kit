import { existsSync } from "../../shared/read-observer";
import { resolveVerificationForRepo, type VerificationEnvironment } from "../../workbench/instance";
import { installedInstance, verificationPolicy } from "../../workbench/workflow-config";
import { listWaivers, targetedTestReceipt } from "../review/baseline-waivers-read";
import type { TaskQueryReader } from "../read-queries";
import { deploymentStages } from "../delivery/delivery-stages";
import { getSpecState } from "../spec/spec-state";
import { isRolloutEndpoint, usesV05 } from "../types";

export interface ReadinessParams {
  task_id: string;
  repo: string;
  head_sha: string;
  branch?: string;
  checkoutDir?: string;
  /** Use the receipt-bound commit to check locks when its branch has no checkout. */
  postPush?: boolean;
  checkEndpoint?: boolean;
  requireDeploymentCi?: boolean;
  /** Limit lock checks to the chosen attachment when capturing independent gate observations. */
  specLockScope?: "attachment";
}

type Task = NonNullable<ReturnType<TaskQueryReader["getTask"]>>;
export type Context = ReturnType<typeof readinessContext>;

/** Select the attached branch and policy context for this revision, retaining historical ledger behavior. */
export function readinessContext(
  ledger: TaskQueryReader,
  params: ReadinessParams,
  task: Task,
  closing: boolean,
) {
  const currentWorkflow = usesV05(ledger, params.task_id);
  const instance = installedInstance(ledger.workbenchRoot);
  const config = currentWorkflow ? instance : undefined;
  // Standalone historical ledgers retain their original verification contract.
  const requireFullVerification = currentWorkflow || instance !== undefined;
  const verification = instance && resolveVerificationForRepo(instance, params.repo);
  const rolloutStages =
    currentWorkflow && isRolloutEndpoint(task.endpoint) ? deploymentStages(config, task.endpoint) : [];
  const acceptsPushReceipt =
    task.endpoint === "push" &&
    instance?.delivery.value.endpoint === "push" &&
    (currentWorkflow ? rolloutStages : deploymentStages(instance, task.endpoint)).length === 0;
  const repoAttachments = ledger.getTaskRepos(params.task_id).filter((r) => r.repo === params.repo);
  const attachments = repoAttachments.filter((r) =>
    params.branch
      ? r.branch === params.branch
      : repoAttachments.length === 1 || r.head_sha === params.head_sha,
  );
  const registeredTree = attachments.length === 1 ? attachments[0].worktree : undefined;
  const policyCheckout =
    params.checkoutDir ?? (registeredTree && existsSync(registeredTree) ? registeredTree : undefined);
  const policies = new Map<VerificationEnvironment, string | undefined>();
  /** Resolve and cache a policy fingerprint only for an eligible environment. Unreadable inputs cannot attest receipts. */
  function expectedPolicy(environment: string | undefined) {
    if (
      !instance ||
      !verification?.stages.length ||
      (environment !== "isolated" && environment !== verification.environment)
    )
      return undefined;
    if (!policies.has(environment)) {
      try {
        policies.set(
          environment,
          verificationPolicy(
            ledger.workbenchRoot,
            params.repo,
            params.head_sha,
            instance,
            environment,
            policyCheckout,
          ),
        );
      } catch {
        // The current inputs cannot attest a previous receipt.
        policies.set(environment, undefined);
      }
    }
    return policies.get(environment);
  }
  const specState = getSpecState(ledger, params.task_id, {
    delivery: params,
    closing,
    lockAttachment:
      params.specLockScope === "attachment" && attachments.length === 1 ? attachments[0] : undefined,
  });
  const waiverBinding = attachments.length === 1 && {
    task_id: params.task_id,
    repo: params.repo,
    head: params.head_sha,
    branch: attachments[0].branch,
    freeze_seq: specState.freeze_seq,
  };
  const requiredKinds = new Set(verification?.required_evidence ?? []);
  let waivers: ReturnType<typeof listWaivers> | undefined;
  let targeted: number | undefined;
  /** Load task waivers lazily and cache the targeted verification receipt when verification first needs it. */
  function getWaivers(forVerification = false) {
    if (!waivers) {
      waivers = listWaivers(ledger, { task: params.task_id });
      if (forVerification && waiverBinding && waivers.length)
        targeted = targetedTestReceipt(ledger, waiverBinding, specState.evidence_floor_seq.test);
    }
    return waivers;
  }
  return {
    ledger,
    params,
    task,
    currentWorkflow,
    instance,
    config,
    attachments,
    policyCheckout,
    verification,
    requireFullVerification,
    rolloutStages,
    acceptsPushReceipt,
    specState,
    floors: specState.evidence_floor_seq,
    waiverBinding,
    requiredKinds,
    expectedPolicy,
    getWaivers,
    get targeted() {
      return targeted;
    },
  };
}
