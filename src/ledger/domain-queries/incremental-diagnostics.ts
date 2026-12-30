import { isOid } from "../../git/git";
import type {
  FullVerificationMeta,
  NonInheritedDiagnostic,
  NonInheritedReason,
  VerificationStageResult,
} from "../../verification-contracts/receipt-types";
import {
  safeDiagnosticSample,
  safeNonInheritedDiagnostic,
} from "../../verification-contracts/non-inherited-diagnostics";
import {
  currentVerificationMeta,
  hasReuseReference,
  verificationStageResults,
  matchesVerificationSelection,
  validIncrementalProof,
} from "../../verification-contracts/verification-receipt";
import { phaseStageClosure, type VerificationSelection } from "../../verification-contracts/stage-selection";
import {
  verificationInputImpact,
  type VerificationInputImpact,
} from "../../verification-contracts/stage-inputs";
import type { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import type { verificationPolicyProofs } from "../../workflow/workflow-config";
import { requiredFixtures, sameFixtures } from "./incremental-inputs";
import type { verificationFreezeWindows } from "./verification-freeze-window";

export type Receipt = { seq: number; sha: string; meta: FullVerificationMeta };
export type StageReceipt = Receipt & { result: VerificationStageResult };
export type Rejection = { reason: NonInheritedReason; impact?: VerificationInputImpact };

/** A known environment mismatch retains the historical policy validation failure. */
export class VerificationEnvironmentMismatch extends Error {}

type HistoricalRow = { seq: number; actor: string; sha: string; payload_json: string };

/** Observe earlier original passes once per row within the existing snapshot, for diagnosis only. */
export function earlierPassObserver(
  task: string,
  windows: ReturnType<typeof verificationFreezeWindows>,
  profile: string | undefined,
) {
  const observed = new Map<number, Set<string>>();
  function originalPasses(row: HistoricalRow) {
    try {
      const payload = JSON.parse(row.payload_json);
      const meta = currentVerificationMeta(payload.meta, task, windows.activeAt(row.seq), true, profile);
      if (
        row.actor !== "tool" ||
        payload.source !== "tool" ||
        payload.kind !== "verify" ||
        !isOid(row.sha) ||
        !meta ||
        meta.startup_failure ||
        meta.failed_phase ||
        !["pass", "fail"].includes(payload.status) ||
        !Array.isArray(meta.selected_stages)
      )
        return new Set<string>();
      const results = verificationStageResults(meta, meta.selected_stages, {
        // Historical runtime retry limits may have changed. Require an intrinsically
        // valid execution shape within the supported range for observation only.
        conditional: false,
        retries: new Map(meta.selected_stages.map((id) => [id, 2])),
      });
      return new Set(
        results
          ?.filter(
            (entry) =>
              entry.exit_code === 0 &&
              !entry.termination &&
              !entry.waiver_id &&
              !hasReuseReference(entry) &&
              validIncrementalProof(entry),
          )
          .map((entry) => entry.stage),
      );
    } catch {
      // Malformed early-round evidence cannot establish an original pass.
      return new Set<string>();
    }
  }
  return (row: HistoricalRow, stage: string) => {
    if (!observed.has(row.seq)) observed.set(row.seq, originalPasses(row));
    return observed.get(row.seq)!.has(stage);
  };
}

/** Diagnose the first failed compatibility predicate in its existing evaluation order. */
export function verificationCompatibility(context: {
  root: string;
  repo: string;
  config: ReturnType<typeof resolveInstance>;
  settings: ReturnType<typeof resolveVerificationForRepo>;
  windows: ReturnType<typeof verificationFreezeWindows>;
  receiptFreeze: (receipt: Receipt) => number | null;
  selection: (receipt: Receipt) => VerificationSelection;
  policy: (receipt: Receipt) => ReturnType<typeof verificationPolicyProofs>;
  changedPaths: (from: string, to: string) => string[];
}) {
  const { root, repo, config, settings, windows, receiptFreeze, selection, policy, changedPaths } = context;
  const scope: Rejection = { reason: "history_or_scope_ineligible" };
  const changed: Rejection = { reason: "policy_or_execution_changed" };
  return (source: StageReceipt, target: StageReceipt): Rejection | undefined => {
    const { result, meta } = source;
    const closure = phaseStageClosure(config, settings.stages, [result.stage]);
    if (
      !(
        source.seq < target.seq &&
        (receiptFreeze(source) === receiptFreeze(target) ||
          (source.sha === target.sha &&
            meta.policy_sha256 === target.meta.policy_sha256 &&
            windows.crosses(source.seq, target.seq, receiptFreeze(target)))) &&
        matchesVerificationSelection(meta, selection(source)) &&
        selection(source).base_sha === selection(target).base_sha &&
        (source.sha !== target.sha ||
          selection(source).changed_files_sha256 === selection(target).changed_files_sha256) &&
        !config.stages.get(result.stage)?.value.always
      )
    )
      return scope;
    if (
      !(
        (meta.environment === target.meta.environment ||
          (meta.environment === "isolated" && target.meta.environment === "worktree")) &&
        typeof meta.offline === "boolean" &&
        meta.offline === target.meta.offline &&
        sameFixtures(meta, target.meta) &&
        requiredFixtures(config, settings, source.meta, selection(source).selected_stages) &&
        requiredFixtures(config, settings, target.meta, selection(target).selected_stages)
      )
    )
      return changed;
    if (!validIncrementalProof(result) || !validIncrementalProof(target.result))
      return { reason: "prior_stage_not_passed" };
    // Only a selected dependency closure can supply complete runtime command bindings.
    if (
      !closure.every((id) => selection(source).selected_stages.includes(id)) ||
      !closure.every((id) => selection(target).selected_stages.includes(id))
    )
      return scope;
    if (
      !(
        result.incremental_execution_sha256 === target.result.incremental_execution_sha256 &&
        result.incremental_policy_sha256 === target.result.incremental_policy_sha256 &&
        policy(source).policy_sha256 === meta.policy_sha256 &&
        policy(target).policy_sha256 === target.meta.policy_sha256 &&
        policy(source).incrementalPolicies.get(result.stage) === result.incremental_policy_sha256 &&
        policy(target).incrementalPolicies.get(result.stage) === target.result.incremental_policy_sha256
      )
    )
      return changed;
    if (source.sha === target.sha) return;
    const impact = verificationInputImpact(
      root,
      repo,
      config,
      settings,
      closure,
      changedPaths(source.sha, target.sha),
      target.meta.environment === "isolated" || source.meta.environment === "isolated"
        ? "isolated"
        : "worktree",
    );
    if (impact)
      return {
        reason: impact.unconditional ? "unconditional_cross_commit" : "affected_paths_changed",
        impact,
      };
  };
}

/** Prefer explicit execution choices even when no policy or execution proof is available. */
export function unavailableProofDiagnostic(noReuse: boolean, always?: boolean): NonInheritedDiagnostic {
  return {
    non_inherited_reason: noReuse ? "no_reuse_flag" : always ? "always_stage" : "policy_or_execution_changed",
  };
}

/** Translate observed rejection facts into a bounded, safe explanation of the actual decision. */
export function rejectionDiagnostic(
  rejection: Rejection,
  id: string,
  config: ReturnType<typeof resolveInstance>,
  settings: ReturnType<typeof resolveVerificationForRepo>,
  repositories: readonly string[],
  reexecuted: ReadonlySet<string>,
): NonInheritedDiagnostic {
  const impact = rejection.impact;
  if (impact?.id && impact.id !== id) {
    const dependency = config.stages
      .get(id)!
      .value.depends_on?.find(
        (dep) =>
          reexecuted.has(dep) && phaseStageClosure(config, settings.stages, [dep]).includes(impact.id!),
      );
    if (dependency)
      return safeNonInheritedDiagnostic(
        {
          non_inherited_reason: "dependency_reexecuted",
          non_inherited_detail: "depends_on: " + dependency,
        },
        repositories,
      )!;
  }
  const samples: string[] = [];
  if (rejection.reason === "affected_paths_changed" && impact) {
    for (const path of impact.paths) {
      if (samples.includes(path) || !safeDiagnosticSample(path, repositories)) continue;
      if ([...samples, path].join(", ").length <= 160) samples.push(path);
      if (samples.length === 3) break;
    }
  }
  return {
    non_inherited_reason: rejection.reason,
    ...(samples.length && { non_inherited_detail: samples.join(", ") }),
  };
}
