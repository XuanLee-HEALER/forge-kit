import { resolve } from "node:path";
import {
  validVerificationRetries,
  verificationRetries,
} from "../../verification-contracts/verification-retries";
import {
  fullReceiptStillValid,
  incrementalReceiptVerifier,
  incrementalNarrowingVerifier,
  receiptStructurallyValid,
} from "../domain-queries/incremental-verification";
import { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import { verificationPolicy } from "../../workflow/workflow-config";
import type { PhaseProjection } from "../phase/phase-types";
import {
  completedVerificationStages,
  currentVerificationMeta,
  fullVerificationStatus,
  hasVerificationSelection,
  hasReuseReference,
  recordedVerificationSelection,
  recordedBlockedStages,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import { verificationFloor } from "../absorb-facts/absorb-evidence-bindings";
import { evidenceSource, type LedgerReader, type VerificationDepth } from "../base/types";
import {
  bindingGap,
  receipt,
  recordedOid,
  type Binding,
  type Fact,
  type EvidencePayload,
} from "./memory-receipt";
import { memoryText } from "./memory-text";

/** Publish only stage names and execution results; a recorded pass cannot prove current policy coverage. */
function stageResults(
  meta: EvidencePayload["meta"],
  retries?: ReadonlyMap<string, number>,
  acceptsReuse?: ReturnType<typeof incrementalReceiptVerifier>,
) {
  if (!Array.isArray(meta?.stages)) return [];
  return meta.stages.flatMap((stage: VerificationStageResult | null) => {
    const name = memoryText(stage?.stage, 96);
    if (!name) return [];
    const code =
      typeof stage?.exit_code === "number" && Number.isInteger(stage.exit_code) ? stage.exit_code : null;
    return [
      {
        stage: name,
        exit_code: code,
        ...(stage?.reused === true && {
          reused: true,
          reused_from_sha: recordedOid(stage.reused_from_sha),
          reused_from_seq: Number.isSafeInteger(stage.reused_from_seq) ? stage.reused_from_seq : null,
        }),
        ...(stage &&
          validVerificationRetries(stage, retries) &&
          stage.attempts !== undefined && {
            attempts: stage.attempts,
            ...(stage.flaky_recovered && { flaky_recovered: true as const }),
          }),
        status:
          code === null ||
          !stage ||
          !validVerificationRetries(stage, retries) ||
          (hasReuseReference(stage) && !acceptsReuse?.(stage))
            ? "unknown"
            : code !== 0 || stage.termination
              ? "fail"
              : "pass",
      },
    ];
  });
}

/** Check executable source and recorded execution depth before using a verification receipt. */
export function verificationReceipt(
  ledger: LedgerReader,
  binding: Binding,
  fact: Fact | undefined,
  phase?: PhaseProjection,
) {
  const meta = fact?.payload.meta;
  let stages = stageResults(meta);
  const kind = fact?.payload.kind ?? "verify";
  const selection = kind === "verify" && meta ? recordedVerificationSelection(meta) : undefined;
  let depth: VerificationDepth | null = null;
  let gap: string | null = null;
  let note: string | null = null;
  let validNarrowing = false;
  if (fact) {
    const { event, payload } = fact;
    const { spec, task } = binding;
    gap = bindingGap(
      binding,
      fact,
      kind === "lint" ? spec.evidence_floor_seq.lint : verificationFloor(spec.evidence_floor_seq),
    );
    const source = evidenceSource(payload, event.actor);
    if (source !== "tool" || event.actor !== "tool")
      gap ??= source === "hook" ? "observation_only" : "unconfirmed_execution";
    else if (kind === "verify") {
      const phaseScope = meta?.verification_scope === "phase";
      const current = currentVerificationMeta(
        meta,
        spec.task_id,
        spec.freeze_seq,
        phaseScope,
        meta?.verification_profile,
      );
      if (
        phaseScope &&
        (phase?.current.phase_id !== meta.phase_id || event.seq <= (phase?.current.start_seq ?? 0))
      )
        gap ??= "different_phase";
      if (!current || spec.state !== "FROZEN" || event.seq <= (spec.freeze_seq ?? 0))
        gap ??= "different_freeze";
      if (meta?.mode === "all" && (stages.length || meta.startup_failure || selection))
        depth = phaseScope ? "targeted" : "full";
      const recordedStages = Array.isArray(current?.stages)
        ? current.stages.flatMap((stage) =>
            typeof stage?.stage === "string" && stage.stage ? [stage.stage] : [],
          )
        : [];
      let acceptsReuse: ReturnType<typeof incrementalReceiptVerifier> | undefined;
      let acceptsNarrowing: ReturnType<typeof incrementalNarrowingVerifier> | undefined;
      let retries: ReturnType<typeof verificationRetries> | undefined;
      if (current && event.sha) {
        try {
          const config = resolveInstance(ledger.workbenchRoot);
          const context = {
            task: task.task_id,
            repo: binding.repo.repo,
            branch: binding.repo.branch,
            base: binding.repo.base_sha,
            head: event.sha,
            dir: resolve(ledger.workbenchRoot, binding.repo.repo),
            freeze: spec.freeze_seq,
            floors: spec.evidence_floor_seq,
            before: Number.MAX_SAFE_INTEGER,
            config,
            profile: current.verification_profile,
          };
          const structural = receiptStructurallyValid(
            ledger,
            { ...context, before: event.seq + 1 },
            event.seq,
          );
          if (structural) {
            validNarrowing = true;
            retries = verificationRetries(config.stages);
            acceptsNarrowing = incrementalNarrowingVerifier(
              ledger,
              { ...context, before: event.seq },
              current,
            );
            if (!phaseScope)
              acceptsReuse = incrementalReceiptVerifier(ledger, { ...context, before: event.seq }, current);
          }
          if (!structural && payload.status === "fail" && (current.startup_failure || current.failed_phase)) {
            const environment = current.environment;
            const settings = resolveVerificationForRepo(
              config,
              binding.repo.repo,
              current.verification_profile,
            );
            if (
              (environment === "isolated" || environment === settings.environment) &&
              current.policy_sha256 ===
                verificationPolicy(
                  ledger.workbenchRoot,
                  binding.repo.repo,
                  event.sha,
                  config,
                  environment,
                  context.dir,
                  current.verification_profile,
                )
            )
              retries = verificationRetries(config.stages);
          }
          if (
            !phaseScope &&
            payload.status === "pass" &&
            !fullReceiptStillValid(ledger, context, event.seq, selection?.selected_stages ?? recordedStages)
          )
            gap ??= "incomplete_stages";
        } catch {
          // Unavailable configuration cannot confirm retries or inherited evidence.
        }
      }
      stages = stageResults(meta, retries, acceptsReuse);
      if (
        payload.status === "pass" &&
        (!current?.policy_sha256 ||
          !/^[a-f0-9]{64}$/.test(current.policy_sha256) ||
          current.startup_failure ||
          (hasVerificationSelection(current)
            ? fullVerificationStatus(
                "pass",
                current,
                selection?.ids ?? [],
                current.policy_sha256,
                undefined,
                {
                  selection,
                  retries,
                  acceptsReuse,
                  acceptsNarrowing,
                },
              ) !== "pass"
            : !completedVerificationStages(current.stages, recordedStages, current, retries)))
      )
        gap ??= "incomplete_stages";
      note = phaseScope ? "phase_verification" : "policy_requires_readiness";
    } else {
      if (kind === "test" || kind === "hurl") {
        if (meta?.mode === "targeted") depth = "targeted";
      } else gap ??= kind === "build" ? "compile_only" : "lint_only";
      if (
        meta?.review_task_id !== task.task_id ||
        meta?.freeze_seq !== spec.freeze_seq ||
        spec.freeze_seq === null ||
        event.seq <= spec.freeze_seq
      )
        gap ??= "different_freeze";
      if (!depth || depth !== task.verification_depth) gap ??= "insufficient_depth";
      if (payload.status === "pass" && (meta?.exit_code !== 0 || meta.termination))
        gap ??= "unconfirmed_execution";
    }
    if (payload.status !== "pass" && payload.status !== "fail") gap ??= "unconfirmed_execution";
  }
  return {
    ...receipt(fact, kind, gap, note),
    depth,
    stages,
    ...(meta?.verification_profile && { verification_profile: memoryText(meta.verification_profile, 96) }),
    ...(Array.isArray(meta?.narrowed_stages) && {
      narrowed_stages: meta.narrowed_stages.map((item) => ({
        id: memoryText(item?.id, 96),
        reason: memoryText(item?.reason, 160),
        status: validNarrowing ? "narrowed" : "unverifiable",
        ...(validNarrowing &&
          item?.prior_pass_seq &&
          item.prior_pass_sha && {
            prior_pass_seq: item.prior_pass_seq,
            prior_pass_sha: recordedOid(item.prior_pass_sha),
          }),
      })),
    }),
    ...(meta?.verification_scope === "phase" && {
      verification_scope: "phase" as const,
      phase_id: memoryText(meta.phase_id, 160),
      requested_stages: Array.isArray(meta.requested_stages)
        ? meta.requested_stages.map((id) => memoryText(id, 96))
        : [],
    }),
    ...(selection && {
      ...(meta?.blocked_stages?.length && {
        blocked_stages: (recordedBlockedStages(meta, selection.selected_stages) ?? []).map(
          ({ id, reason, blocked_by }) => ({
            id: memoryText(id, 96) ?? "",
            reason,
            blocked_by: blocked_by.map((upstream) => memoryText(upstream, 96) ?? ""),
          }),
        ),
      }),
      skipped_stages: selection.skipped_stages.map(({ id, reason }) => ({
        id: memoryText(id, 96) ?? "",
        reason,
      })),
    }),
  };
}
