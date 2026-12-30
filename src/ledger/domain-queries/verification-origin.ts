import {
  hasReuseReference,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import { sameFixtures } from "./incremental-inputs";
import type { verificationFreezeWindows } from "./verification-freeze-window";
import type { incrementalVerificationEvents } from "./verification-reuse";

export type Receipt = { seq: number; sha: string; meta: FullVerificationMeta };
export type StageReceipt = Receipt & { result: VerificationStageResult };
export type Origin = { source?: StageReceipt; reason?: string };
type Row = ReturnType<typeof incrementalVerificationEvents>[number];
export type Validated = { receipt: Receipt; results: VerificationStageResult[]; selected: string[] };

/** Locate the original execution under same-freeze and exact-head cross-freeze rules. */
export function scanVerificationOrigin(
  history: Row[],
  target: StageReceipt,
  targetFloor: number,
  windows: ReturnType<typeof verificationFreezeWindows>,
  targetFreeze: number | null,
  ignorable: (row: Row) => boolean,
  validate: (row: Row) => Validated | undefined,
  compatible: (candidate: StageReceipt, target: StageReceipt) => boolean,
  dependencyClosure: (id: string) => string[],
): Origin {
  let reason = "no_prior_pass";
  for (const row of history) {
    if (row.seq >= target.seq || ignorable(row)) continue;
    if (row.seq < targetFloor) {
      if (!windows.crosses(row.seq, target.seq, targetFreeze)) continue;
      if (row.sha !== target.sha) {
        const prior = JSON.parse(row.payload_json).meta?.stages;
        if (
          Array.isArray(prior) &&
          prior.some(
            (entry) =>
              entry?.stage === target.result.stage &&
              entry.exit_code === 0 &&
              !entry.termination &&
              !entry.waiver_id &&
              !hasReuseReference(entry),
          )
        )
          reason = "head_changed";
        continue;
      }
    }
    const event = validate(row);
    if (!event) {
      const payload = JSON.parse(row.payload_json);
      const recorded =
        payload.kind === "verify" && Array.isArray(payload.meta?.stages)
          ? payload.meta.stages.find(
              (stage: VerificationStageResult | null) => stage?.stage === target.result.stage,
            )
          : undefined;
      if (payload.status === "fail" && (payload.meta?.startup_failure || payload.meta?.failed_phase))
        return { reason: "prior_failed" };
      // The batch can fail while the target succeeds. Invalid receipts still
      // prohibit reuse, but a recorded stage pass must not diagnose a failure.
      if (payload.status === "fail" && (!recorded || !realPass(recorded))) return { reason: "prior_failed" };
      return {
        reason:
          payload.meta?.policy_sha256 !== target.meta.policy_sha256 ? "policy_changed" : "inputs_changed",
      };
    }
    if (!event.selected.includes(target.result.stage)) continue;
    const narrowed = event.receipt.meta.narrowed_stages?.find((entry) => entry.id === target.result.stage);
    if (narrowed) {
      if (!narrowed.prior_pass_seq) return { reason: "no_prior_pass" };
      continue;
    }
    const result = event.results.find((stage) => stage.stage === target.result.stage);
    if (!result) {
      const blocked = event.receipt.meta.blocked_stages ?? [];
      const closure = new Set(dependencyClosure(target.result.stage));
      // A validated incomplete receipt establishes a fail-fast stop. Across
      // freezes an independent, unvisited stage has no newer failure witness.
      if (
        row.seq < targetFloor &&
        !blocked.some((entry) => closure.has(entry.id)) &&
        !event.results.some((entry) => closure.has(entry.stage) && !realPass(entry))
      )
        continue;
      return { reason: "prior_failed" };
    }
    if (!realPass(result)) return { reason: "prior_failed" };
    if (hasReuseReference(result)) continue;
    const candidate = { ...event.receipt, result };
    if (compatible(candidate, target)) return { source: candidate };
    if (
      result.incremental_policy_sha256 !== target.result.incremental_policy_sha256 ||
      (candidate.meta.freeze_seq !== targetFreeze &&
        candidate.meta.policy_sha256 !== target.meta.policy_sha256)
    )
      return { reason: "policy_changed" };
    if (
      result.incremental_execution_sha256 !== target.result.incremental_execution_sha256 ||
      !sameFixtures(candidate.meta, target.meta) ||
      candidate.meta.offline !== target.meta.offline
    )
      return { reason: "inputs_changed" };
    return { reason: candidate.sha === target.sha ? "inputs_changed" : "head_changed" };
  }
  return { reason };
}

/** Recognize a satisfied, non-waived stage result without asserting origin validity. */
export function realPass(result: VerificationStageResult) {
  return result.exit_code === 0 && !result.termination && !result.waiver_id;
}

/** Share producer and preview decisions without trusting a prior reference supplied by a caller. */
export function originDecision(
  find: (target: StageReceipt, narrowing: boolean) => Origin,
  before: number,
  head: string,
  alwaysStages: ReadonlySet<string>,
) {
  return (
    id: string,
    proof: Pick<VerificationStageResult, "incremental_policy_sha256" | "incremental_execution_sha256">,
    meta: FullVerificationMeta,
    narrowing = false,
    noReuse = false,
  ): { candidate?: VerificationStageResult; invalidation_reason?: string } => {
    if (noReuse) return { invalidation_reason: "no_reuse_flag" };
    if (alwaysStages.has(id)) return { invalidation_reason: "always_stage" };
    const result = { stage: id, exit_code: 0, ...proof };
    try {
      const { source, reason } = find({ seq: before, sha: head, meta, result }, narrowing);
      if (source)
        return {
          candidate: {
            ...result,
            reused: true,
            reused_from_sha: source.sha,
            reused_from_seq: source.seq,
            duration_ms: 0,
          },
        };
      return { invalidation_reason: reason };
    } catch {
      return { invalidation_reason: "inputs_changed" };
    }
  };
}
