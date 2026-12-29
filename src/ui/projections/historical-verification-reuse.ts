import { verificationRetries } from "../../verification-contracts/verification-retries";
import {
  incrementalReceiptVerifier,
  incrementalNarrowingVerifier,
  receiptStructurallyValid,
} from "../../ledger/domain-queries/incremental-verification";
import { replaySpecEvents } from "../../ledger/spec/spec-state";
import { verificationPolicy } from "../../workflow/workflow-config";
import { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import {
  fullVerificationStatus,
  matchesVerificationSelection,
  verificationStageFacts,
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
      const settings = resolveVerificationForRepo(config, binding.repo, meta.verification_profile);
      if (meta.environment !== "worktree" && meta.environment !== "isolated") return;
      const directed = meta.verification_scope === "phase";
      const selection = verificationSelection(
        binding.dir,
        directed ? (meta.base_sha ?? null) : binding.base,
        binding.head,
        config,
        settings.stages,
        directed ? meta.requested_stages : undefined,
        {
          root: ledger.workbenchRoot,
          repo: binding.repo,
          settings,
          version: meta.selection_version === 2 ? 2 : 1,
          environment: meta.environment,
        },
      ).receipt;
      const policy = verificationPolicy(
        ledger.workbenchRoot,
        binding.repo,
        binding.head,
        config,
        meta.environment,
        binding.dir,
        meta.verification_profile,
      );
      if (policy !== meta.policy_sha256) return;
      const structural = receiptStructurallyValid(
        ledger,
        { ...binding, floors, config, profile: meta.verification_profile, before: binding.before + 1 },
        binding.before,
      );
      const acceptsReuse = incrementalReceiptVerifier(
        ledger,
        { ...binding, floors, config, profile: meta.verification_profile },
        meta,
      );
      const reused = new Set<string>();
      const expectation = {
        conditional: true,
        retries: verificationRetries(config.stages),
        selection,
        dependencies: new Map([...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
        failFast: settings.fail_fast,
        alwaysStages: new Set(settings.stages.filter((id) => config.stages.get(id)?.value.always)),
        acceptsNarrowing: incrementalNarrowingVerifier(
          ledger,
          { ...binding, floors, config, profile: meta.verification_profile },
          meta,
        ),
        acceptsReuse: (result: VerificationStageResult) => {
          const accepted = structural && !directed && acceptsReuse(result);
          if (accepted) reused.add(result.stage);
          return accepted;
        },
      };
      const results = verificationStageFacts(status, meta, selection.selected_stages, expectation);
      // An invalid batch can still contain independently displayable waiver facts.
      // Keep those separate from accepted stage and retry evidence.
      const waiverResults =
        !directed &&
        !meta.startup_failure &&
        !meta.failed_phase &&
        matchesVerificationSelection(meta, selection)
          ? results
          : undefined;
      if (!structural && !(status === "fail" && (meta.startup_failure || meta.failed_phase)))
        return { status: undefined, reused, retried: new Set<string>(), results: undefined, waiverResults };
      const verified = fullVerificationStatus(
        status,
        meta,
        settings.stages,
        policy,
        acceptsWaiver,
        expectation,
      );
      return {
        status: verified,
        waiverResults,
        reused,
        results,
        retried: new Set(
          results?.filter((result) => result.attempts !== undefined).map((result) => result.stage),
        ),
      };
    });
  } catch {
    // Unavailable historical commits, configuration or proof cannot attest a pass.
    return undefined;
  }
}
