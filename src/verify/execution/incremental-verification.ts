import { statSync, realpathSync } from "node:fs";
import { sha256Hex } from "../../shared/hash";
import { phaseStageClosure } from "../../verification-contracts/stage-selection";
import { incrementalEvidence } from "../../ledger/domain-queries/incremental-verification";
import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { verificationPolicyProofs } from "../../workflow/workflow-config";
import type { VerificationCheckout } from "../isolation/verification-checkout";
import type { VerificationRun } from "./verification-run";

export function incrementalMeta(run: VerificationRun): FullVerificationMeta {
  return {
    ...run.selection,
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
  if (run.kind || run.phaseBinding || !run.execution?.keys || !run.environment) return;
  const settings = resolveVerificationForRepo(config, run.snap.repo);
  const proofs = verificationPolicyProofs(
    run.root,
    run.snap.repo,
    run.snap.head,
    config,
    run.environment,
    run.snap.dir,
  );
  const keys = run.execution.keys as [string, string, unknown][];
  const toolVersions = [process.execPath, "git"].map((command) => {
    const path = Bun.which(command);
    const stat = path && statSync(path, { throwIfNoEntry: false });
    return stat ? [path, stat.size, stat.mtimeMs] : [command, null];
  });
  const sourceDir = realpathSync(run.snap.dir);
  const stat = statSync(sourceDir);
  const identity = [sourceDir, stat.dev, stat.ino];
  const stable = [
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
            closureBound ? "forge.incremental-execution.v1" : "forge.partial-execution.v1",
            stable,
            keys.filter(([type, stage]) => type === "prepare" || closure.includes(stage)),
          ]),
        );
        const proof = { incremental_policy_sha256: policy, incremental_execution_sha256: execution };
        run.incrementalProofs.set(id, proof);
        if (closureBound && !config.stages.get(id)?.value.always) {
          const candidate = evidence.candidate(id, proof, meta);
          if (candidate) run.incrementalCandidates.set(id, candidate);
        }
      }
    })
    .deferred();
}
