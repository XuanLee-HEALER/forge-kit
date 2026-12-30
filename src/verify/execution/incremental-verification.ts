import { statSync, realpathSync } from "node:fs";
import { sha256Hex } from "../../shared/hash";
import { phaseStageClosure } from "../../verification-contracts/stage-selection";
import { incrementalEvidence } from "../../ledger/domain-queries/incremental-verification";
import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { verificationPolicyProofs } from "../../workflow/workflow-config";
import {
  verificationFileKey,
  verificationFileVersion,
} from "../../verification-runtime/execution/verification-launch";
import type { VerificationCheckout } from "../isolation/verification-checkout";
import type { VerificationRun } from "./verification-run";

export function incrementalMeta(run: VerificationRun): FullVerificationMeta {
  return {
    ...run.selection,
    ...(run.profile !== undefined && { verification_profile: run.profile }),
    ...run.fullScope,
    ...run.phaseBinding,
    environment: run.environment,
    policy_sha256: run.policyDigest,
    offline: run.offline,
    fixture_sha256: run.fixtures?.digests,
  };
}

function context(run: VerificationRun, config: ReturnType<typeof resolveInstance>, before = Infinity) {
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

/** Resolve actual per-stage execution inputs and look up origins before running prepare. */
export function prepareIncrementalVerification(
  run: VerificationRun,
  config: ReturnType<typeof resolveInstance>,
  checkout: VerificationCheckout,
  stages: string[],
  offline: boolean,
) {
  if (run.kind || !run.execution?.keys || !run.environment) return;
  run.recheckManifest();
  const settings = resolveVerificationForRepo(config, run.snap.repo, run.profile);
  const proofs = verificationPolicyProofs(
    run.root,
    run.snap.repo,
    run.snap.head,
    config,
    run.environment,
    run.snap.dir,
    run.profile,
  );
  const keys = run.execution.keys as [string, string, unknown][];
  const stableInputs = () => {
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
  };
  const stable = stableInputs();
  run.recheckIncrementalInputs = () => {
    if (JSON.stringify(stableInputs()) !== JSON.stringify(stable))
      throw new Error("Configured verification execution inputs changed during this run");
  };
  const meta = incrementalMeta(run);
  run.ledger.db
    .transaction(() => {
      const evidence = incrementalEvidence(run.ledger, context(run, config));
      for (const id of stages) {
        const closure = phaseStageClosure(config, settings.stages, [id]);
        // Unselected dependencies are satisfied for execution, but their commands have no runtime binding.
        const closureBound = closure.every((stage) => run.execution!.stages.has(stage));
        const policy = proofs.incrementalPolicies.get(id);
        if (!policy) continue;
        const execution = sha256Hex(
          JSON.stringify([
            closureBound ? "forge.incremental-execution.v2" : "forge.partial-execution.v2",
            stable,
            keys.filter(([type, stage]) => type === "prepare" || closure.includes(stage)),
          ]),
        );
        const proof = { incremental_policy_sha256: policy, incremental_execution_sha256: execution };
        run.incrementalProofs.set(id, proof);
        const narrowing = run.narrowRequests.has(id);
        if ((!run.phaseBinding || narrowing) && closureBound && !config.stages.get(id)?.value.always) {
          const candidate = evidence.candidate(id, proof, meta, narrowing);
          if (candidate) run.incrementalCandidates.set(id, candidate);
        }
      }
    })
    .deferred();
}
