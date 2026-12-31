import { statSync, realpathSync } from "node:fs";
import { canonicalRepoPath } from "../../workbench/config";
import { sha256Hex } from "../../shared/hash";
import { phaseStageClosure } from "../../verification-contracts/stage-selection";
import { incrementalEvidence } from "../../ledger/domain-queries/incremental-verification";
import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import type {
  NonInheritedDiagnostic,
  VerificationStageResult,
} from "../../verification-contracts/receipt-types";
import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { verificationPolicyProofs } from "../../workflow/workflow-config";
import {
  verificationFileKey,
  verificationFileVersion,
} from "../../verification-runtime/execution/verification-launch";
import {
  rejectionDiagnostic,
  unavailableProofDiagnostic,
} from "../../ledger/domain-queries/incremental-diagnostics";
import type { VerificationCheckout } from "../isolation/verification-checkout";
import { verificationMetadata } from "./verification-preparation";
import type { TaskReadAccess } from "../../ledger/base/types";
import type { VerificationRun } from "./verification-run";
import type { executionSnapshot } from "../../ledger/delivery-checks/execution";
import type { VerificationEnvironment } from "../../workbench/instance";
import type { PhaseVerificationBinding } from "./verification-phase";

export function incrementalMeta(run: VerificationRun): FullVerificationMeta {
  return verificationMetadata({
    selection: run.selection,
    profile: run.profile,
    fullScope: run.fullScope,
    phaseBinding: run.phaseBinding,
    environment: run.environment,
    policyDigest: run.policyDigest,
    offline: run.offline,
    fixtureDigests: run.fixtures?.digests,
  });
}

interface EvidenceInputs {
  readonly root: string;
  readonly snap: ReturnType<typeof executionSnapshot>;
  readonly ledger: TaskReadAccess;
  readonly profile?: string;
  readonly environment?: VerificationEnvironment;
  readonly phaseBinding?: PhaseVerificationBinding;
  readonly narrowRequests: ReadonlyMap<string, string>;
}
interface IncrementalDecision extends Partial<NonInheritedDiagnostic> {
  id: string;
  proof?: { incremental_policy_sha256: string; incremental_execution_sha256: string };
  candidate?: VerificationStageResult;
  invalidation_reason?: string;
}

function context(run: EvidenceInputs, config: ReturnType<typeof resolveInstance>, before = Infinity) {
  const { snap } = run;
  return {
    task: snap.task_id,
    repo: snap.repo,
    branch: snap.branch,
    base: snap.base,
    head: snap.head,
    dir: snap.dir,
    freeze: snap.freeze_seq,
    floors: snap.floors,
    config,
    before,
    profile: run.profile,
  };
}

/** Observe stable execution inputs without provisioning a checkout or acquiring a lease. */
export function observeIncrementalInputs(
  run: EvidenceInputs,
  checkout: Pick<VerificationCheckout, "baseEnv" | "worktreeGitlinks">,
  offline: boolean,
) {
  const toolVersions = [process.execPath, "git"].map((command) => {
    const path = Bun.which(command);
    if (!path) throw new Error("Verification tool is not executable: " + command);
    return verificationFileKey(verificationFileVersion(path));
  });
  const sourceDir = realpathSync(run.snap.dir);
  const stat = statSync(sourceDir, { bigint: true });
  const identity = [sourceDir, String(stat.dev), String(stat.ino)];
  return [
    Bun.version,
    process.platform,
    process.arch,
    toolVersions,
    checkout.baseEnv.PATH,
    checkout.baseEnv.LANG,
    offline,
    checkout.baseEnv.BUN_INSTALL_CACHE_DIR,
    identity,
    checkout.worktreeGitlinks?.length ? checkout.worktreeGitlinks : [],
  ];
}

/** Resolve proof and candidate decisions from the same read-only snapshot for plan and execution. */
export function incrementalDecisions(
  run: EvidenceInputs,
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
  meta: FullVerificationMeta,
  stable: unknown[],
  execution: { keys?: unknown[]; stages: ReadonlyMap<string, unknown> },
  noReuse = false,
  proofs = verificationPolicyProofs(
    run.root,
    run.snap.repo,
    run.snap.head,
    config,
    run.environment!,
    run.snap.dir,
    run.profile,
  ),
): IncrementalDecision[] {
  const settings = resolveVerificationForRepo(config, run.snap.repo, run.profile);
  const keys = execution.keys as [string, string, unknown][] | undefined;
  return run.ledger.db
    .transaction(() => {
      const evidence = incrementalEvidence(run.ledger, context(run, config));
      const reexecuted = new Set<string>();
      const repositories = [...config.repoAliases, ...config.repos, run.snap.repo, run.snap.dir];
      for (const repo of config.repoAliases) {
        try {
          repositories.push(canonicalRepoPath(run.root, repo));
        } catch {
          // The configured alias remains available for redaction if its checkout is missing.
        }
      }
      return stages.map((id): IncrementalDecision => {
        const always = config.stages.get(id)?.value.always;
        const recordRun = (decision: IncrementalDecision) => {
          if (!run.narrowRequests.has(id)) reexecuted.add(id);
          return decision;
        };
        const closure = phaseStageClosure(config, settings.stages, [id]);
        // Unselected dependencies are satisfied for execution, but their commands have no runtime binding.
        const closureBound = closure.every((stage) => execution.stages.has(stage));
        const policy = proofs.incrementalPolicies.get(id);
        if (!policy || !keys)
          return recordRun({
            id,
            invalidation_reason: "inputs_changed",
            ...unavailableProofDiagnostic(noReuse, always),
          });
        const executionDigest = sha256Hex(
          JSON.stringify([
            closureBound ? "forge.incremental-execution.v2" : "forge.partial-execution.v2",
            stable,
            keys.filter(([type, stage]) => type === "prepare" || closure.includes(stage)),
          ]),
        );
        const proof = { incremental_policy_sha256: policy, incremental_execution_sha256: executionDigest };
        const narrowing = run.narrowRequests.has(id);
        if (noReuse)
          return recordRun({
            id,
            proof,
            invalidation_reason: "no_reuse_flag",
            non_inherited_reason: "no_reuse_flag",
          });
        if (always)
          return recordRun({
            id,
            proof,
            invalidation_reason: "always_stage",
            non_inherited_reason: "always_stage",
          });
        if (!closureBound)
          return recordRun({
            id,
            proof,
            invalidation_reason: "inputs_changed",
            non_inherited_reason: "history_or_scope_ineligible",
          });
        if (run.phaseBinding && !narrowing)
          return recordRun({
            id,
            proof,
            invalidation_reason: "phase_scope",
            non_inherited_reason: "history_or_scope_ineligible",
          });
        const { rejection, ...decision } = evidence.decision(id, proof, meta, narrowing, noReuse);
        if (decision.candidate) return { id, proof, ...decision };
        return recordRun({
          id,
          proof,
          ...decision,
          ...rejectionDiagnostic(
            rejection ?? { reason: "history_or_scope_ineligible" },
            id,
            config,
            settings,
            repositories,
            reexecuted,
          ),
        });
      });
    })
    .deferred();
}

/** Resolve actual per-stage execution inputs and look up origins before running prepare. */
export function prepareIncrementalVerification(
  run: VerificationRun,
  config: ReturnType<typeof resolveInstance>,
  checkout: VerificationCheckout,
  stages: string[],
  offline: boolean,
  noReuse = false,
) {
  if (run.kind || !run.environment) return;
  if (!run.execution?.keys) {
    for (const id of stages)
      run.incrementalDiagnostics.set(
        id,
        unavailableProofDiagnostic(noReuse, config.stages.get(id)?.value.always),
      );
    return;
  }
  run.recheckManifest();
  const stableInputs = () => observeIncrementalInputs(run, checkout, offline);
  const stable = stableInputs();
  run.recheckIncrementalInputs = () => {
    if (JSON.stringify(stableInputs()) !== JSON.stringify(stable))
      throw new Error("Configured verification execution inputs changed during this run");
  };
  for (const decision of incrementalDecisions(
    run,
    config,
    stages,
    incrementalMeta(run),
    stable,
    run.execution,
    noReuse,
  )) {
    if (decision.proof) run.incrementalProofs.set(decision.id, decision.proof);
    if (decision.non_inherited_reason)
      run.incrementalDiagnostics.set(decision.id, {
        non_inherited_reason: decision.non_inherited_reason,
        ...(decision.non_inherited_detail && { non_inherited_detail: decision.non_inherited_detail }),
      });
    if ("candidate" in decision && decision.candidate)
      run.incrementalCandidates.set(decision.id, decision.candidate);
  }
}
