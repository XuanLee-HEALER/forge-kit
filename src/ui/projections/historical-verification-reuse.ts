import { incrementalReceiptVerifier } from "../../ledger/domain-queries/incremental-verification";
import { replaySpecEvents } from "../../ledger/spec/spec-state";
import { verificationPolicy } from "../../workflow/workflow-config";
import { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import {
  fullVerificationStatus,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import type { ReadLedger } from "./ledger-reader";
import { withTaskGit } from "../http/readonly-git";

/** Recheck the mixed receipt using its historical candidate and mount, never the live branch head. */
export function historicalReuse(
  ledger: ReadLedger,
  binding: Omit<Parameters<typeof incrementalReceiptVerifier>[1], "config">,
  meta: FullVerificationMeta,
  status: string,
  acceptsWaiver: (result: VerificationStageResult) => boolean,
) {
  try {
    const { freezeSeq, amendSeq, floors } = replaySpecEvents(ledger, binding.task, binding.before);
    if (freezeSeq !== binding.freeze || (amendSeq !== null && amendSeq > (freezeSeq ?? 0))) return;
    return withTaskGit(ledger.workbenchRoot, [{ repo: binding.repo }], () => {
      const config = resolveInstance(ledger.workbenchRoot);
      const settings = resolveVerificationForRepo(config, binding.repo);
      if (meta.environment !== "worktree" && meta.environment !== "isolated") return;
      const selection = verificationSelection(
        binding.dir,
        binding.base,
        binding.head,
        config,
        settings.stages,
      ).receipt;
      const policy = verificationPolicy(
        ledger.workbenchRoot,
        binding.repo,
        binding.head,
        config,
        meta.environment,
        binding.dir,
      );
      if (policy !== meta.policy_sha256) return;
      const acceptsReuse = incrementalReceiptVerifier(ledger, { ...binding, floors, config }, meta);
      const reused = new Set<string>();
      const verified = fullVerificationStatus(status, meta, settings.stages, policy, acceptsWaiver, {
        conditional: true,
        selection,
        dependencies: new Map([...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
        failFast: settings.fail_fast,
        acceptsReuse: (result) => {
          const accepted = acceptsReuse(result);
          if (accepted) reused.add(result.stage);
          return accepted;
        },
      });
      return { status: verified, reused };
    });
  } catch {
    // Unavailable historical commits, configuration or proof cannot attest a pass.
    return undefined;
  }
}
