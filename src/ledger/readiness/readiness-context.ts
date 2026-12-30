import { resolve } from "node:path";
import { getCanonicalGitCommonDir, getGitTopLevel } from "../../git/git-cmd";
import { existsSync, realpathSync } from "../../shared/read-observer";
import { resolveVerificationForRepo, type VerificationEnvironment } from "../../workbench/instance";
import {
  hasConditionalVerificationStages,
  type VerificationSelection,
} from "../../verification-contracts/stage-selection";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import { installedInstance, verificationPolicy } from "../../workflow/workflow-config";
import { listWaivers, targetedTestReceipt } from "../review-facts/baseline-waivers-read";
import type { TaskQueryReader } from "../base/read-queries";
import { deploymentStages } from "../delivery-plan/delivery-stages";
import { getSpecState } from "../spec/spec-state";
import { isRolloutEndpoint, usesV05 } from "../base/types";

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
  profile?: string,
) {
  const currentWorkflow = usesV05(ledger, params.task_id);
  const instance = installedInstance(ledger.workbenchRoot);
  const config = currentWorkflow ? instance : undefined;
  // Standalone historical ledgers retain their original verification contract.
  const requireFullVerification = currentWorkflow || instance !== undefined;
  const verification = instance && resolveVerificationForRepo(instance, params.repo, profile);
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
            profile,
          ),
        );
      } catch {
        // The current inputs cannot attest a previous receipt.
        policies.set(environment, undefined);
      }
    }
    return policies.get(environment);
  }
  const conditional = !!(
    instance &&
    verification &&
    hasConditionalVerificationStages(instance, verification.stages)
  );
  const selections = new Map<string, VerificationSelection | null>();
  /** Recompute the manifest once from the unique attachment's own local object database. */
  function expectedVerificationSelection(version: 1 | 2 = 1, environment?: string) {
    const key = version + ":" + environment;
    if (selections.has(key)) return selections.get(key) ?? undefined;
    selections.set(key, null);
    if (!instance || !verification?.stages.length || attachments.length !== 1) return;
    try {
      const primary = realpathSync(resolve(ledger.workbenchRoot, params.repo));
      if (getGitTopLevel(primary) !== primary) return;
      const common = getCanonicalGitCommonDir(primary);
      if (!common) return;
      const dir =
        policyCheckout && getCanonicalGitCommonDir(policyCheckout) === common ? policyCheckout : primary;
      const selection = verificationSelection(
        dir,
        attachments[0].base_sha,
        params.head_sha,
        instance,
        verification.stages,
        undefined,
        { root: ledger.workbenchRoot, repo: params.repo, settings: verification, version, environment },
      ).receipt;
      selections.set(key, selection);
      return selection;
    } catch {
      // Current Git inputs cannot attest a receipt's selection.
    }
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
    profile,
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
    conditional,
    expectedVerificationSelection,
    getWaivers,
    get targeted() {
      return targeted;
    },
  };
}
