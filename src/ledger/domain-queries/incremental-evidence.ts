import { isOid } from "../../git/git";
import { sha256Hex } from "../../shared/hash";
import {
  phaseStageClosure,
  hasConditionalVerificationStages,
} from "../../verification-contracts/stage-selection";
import {
  currentVerificationMeta,
  verificationEventResults,
  matchesVerificationSelection,
  hasVerificationSelection,
  hasReuseReference,
  validIncrementalProof,
  matchesVerificationProfile,
  type NarrowedStage,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import {
  listWaivers,
  waiverReferenceValid,
  waivedStageTargetedReceipt,
  priorTargetedTestReceipt,
  type Binding,
} from "../review-facts/baseline-waivers-read";
import { computeEntryHash, type TaskReadAccess } from "../base/types";
import { verifyRead } from "../base/chain-check";
import { incrementalVerificationEvents } from "./verification-reuse";
import { requiredFixtures, sameFixtures } from "./incremental-inputs";
import {
  scanVerificationOrigin,
  originDecision,
  realPass,
  type Origin,
  type Receipt,
  type StageReceipt,
} from "./verification-origin";

import {
  createEvidenceEvaluation,
  policy,
  selection,
  receiptFreeze,
  type EvidenceEvaluation,
  type EvidenceRow,
  type IncrementalContext,
} from "./incremental-evaluation";

export type { IncrementalContext } from "./incremental-evaluation";
type StageProof = Pick<VerificationStageResult, "incremental_policy_sha256" | "incremental_execution_sha256">;

/** Memoize origin checks within this snapshot, including negative evidence. */
function find(evaluation: EvidenceEvaluation, target: StageReceipt, narrowing = false): Origin {
  const { origins } = evaluation.cache;
  const { seq, sha, meta, result } = target;
  const key = JSON.stringify([
    seq,
    receiptFreeze(evaluation, target),
    sha,
    result.stage,
    result.incremental_policy_sha256,
    result.incremental_execution_sha256,
    meta.environment,
    meta.policy_sha256,
    meta.verification_scope,
    meta.phase_id,
    meta.phase_start_seq,
    narrowing,
    meta.offline,
    meta.fixture_sha256,
    meta.base_sha,
    meta.changed_files_sha256,
    meta.selected_stages,
    meta.requested_stages,
  ]);
  if (origins.has(key)) return origins.get(key)!;
  const origin = scanOrigin(evaluation, target, narrowing);
  origins.set(key, origin);
  return origin;
}

/** Always check the evidence snapshot before reading or reusing its bounded rows. */
function eventRows(evaluation: EvidenceEvaluation, checkChain = true) {
  const { ledger, task, repo, branch, freeze, floor, before, mount, attachmentEvent, base } =
    evaluation.inputs;
  const { cache } = evaluation;
  if (
    freeze === null ||
    !mount ||
    !attachmentEvent ||
    computeEntryHash(attachmentEvent) !== attachmentEvent.entry_hash ||
    mount.event_type !== "REPO_ATTACHED" ||
    JSON.parse(mount.payload_json).base_sha !== base ||
    (checkChain && !(cache.chain ??= verifyRead(ledger, task).ok))
  )
    throw new Error("Invalid verification evidence snapshot");
  return (cache.rows ??= incrementalVerificationEvents(ledger.db, task, repo, branch, floor, before));
}

/** Validate a waiver and its targeted witness against the receipt's original freeze. */
function acceptsWaiver(
  { inputs }: EvidenceEvaluation,
  receipt: Receipt,
  binding: Binding,
  status: unknown,
  result: VerificationStageResult,
) {
  const { ledger, task, before, freeze, floors, attachmentFloor } = inputs;
  const { meta, seq } = receipt;
  if (meta.verification_scope === "phase") return false;
  const waiver = waiverReferenceValid(listWaivers(ledger, { task, before }), binding, result, seq, meta);
  if (!waiver) return false;
  // An approved exact-binding waiver can continue execution before a targeted pass.
  // A failed batch can lack that witness; full-pass consumers still require a targeted pass.
  if (status === "fail" && !("failure_fingerprint" in waiver) && result.targeted_seq === undefined)
    return true;
  // Historical witnesses belong to their original freeze; revocation still uses the snapshot above.
  const [testFloor, testBefore] =
    binding.freeze_seq === freeze
      ? [floors.test, before]
      : [Math.max(binding.freeze_seq ?? 0, attachmentFloor + 1), seq];
  const targeted = priorTargetedTestReceipt(ledger, binding, testBefore, testFloor, testBefore);
  return (
    waivedStageTargetedReceipt(ledger, waiver, binding, result, seq, testFloor, targeted, testBefore) !==
    undefined
  );
}

/** Validate a historical receipt, retaining the original rejection and memoization boundaries. */
function validate(evaluation: EvidenceEvaluation, row: EvidenceRow) {
  const {
    task,
    repo,
    branch,
    freeze,
    floor,
    windows,
    profile,
    config,
    settings,
    alwaysStages,
    dependencies,
    retries,
  } = evaluation.inputs;
  const { validated, rejected } = evaluation.cache;
  if (validated.has(row.seq)) return validated.get(row.seq);
  const payload = JSON.parse(row.payload_json);
  const sourceFreeze = windows.activeAt(row.seq);
  if (row.seq >= floor && sourceFreeze !== freeze) return;
  const meta = currentVerificationMeta(payload.meta, task, sourceFreeze, true, profile);
  if (
    payload.source !== "tool" ||
    row.actor !== "tool" ||
    payload.kind !== "verify" ||
    !meta ||
    meta.startup_failure ||
    meta.failed_phase ||
    !isOid(row.sha) ||
    (meta.offline !== undefined && typeof meta.offline !== "boolean")
  )
    return;
  const receipt = { seq: row.seq, sha: row.sha, meta };
  const expected = selection(evaluation, receipt);
  if (!sameFixtures(meta, meta) || !requiredFixtures(config, settings, meta, expected.selected_stages)) {
    rejected.set(row.seq, { reason: "policy_or_execution_changed" });
    return;
  }
  const conditional =
    meta.verification_scope === "phase" || hasConditionalVerificationStages(config, settings.stages);
  if (hasVerificationSelection(meta) && !matchesVerificationSelection(meta, expected)) return;
  const binding = { task_id: task, repo, branch, head: row.sha, freeze_seq: sourceFreeze };
  const livePolicy = policy(evaluation, receipt).policy_sha256;
  if (livePolicy !== meta.policy_sha256) rejected.set(row.seq, { reason: "policy_or_execution_changed" });
  const results = verificationEventResults(payload.status, meta, settings.stages, livePolicy, {
    conditional,
    alwaysStages,
    acceptsNarrowing: (entry) => acceptsNarrowing(evaluation, receipt, entry),
    selection: expected,
    dependencies,
    retries,
    failFast: settings.fail_fast,
    acceptsWaiver: (result) => acceptsWaiver(evaluation, receipt, binding, payload.status, result),
    acceptsReuse: (result) => {
      if (meta.verification_scope === "phase") return false;
      const { source: origin } = find(evaluation, { ...receipt, result });
      return !!origin && result.reused_from_seq === origin.seq && result.reused_from_sha === origin.sha;
    },
  });
  const bound = results?.every((result) => {
    if (
      validIncrementalProof(result) &&
      policy(evaluation, receipt).incrementalPolicies.get(result.stage) !== result.incremental_policy_sha256
    ) {
      rejected.set(row.seq, { reason: "policy_or_execution_changed" });
      return false;
    }
    if (hasReuseReference(result) || !Object.hasOwn(meta, "offline")) return true;
    const stage = config.stages.get(result.stage)!.value;
    const action = config.actions.get(stage.action)!.value;
    return (
      result.action === stage.action &&
      result.options_sha256 === sha256Hex(JSON.stringify([action, stage.options]))
    );
  });
  const verified = results && bound ? { receipt, results, selected: expected.selected_stages } : undefined;
  validated.set(row.seq, verified);
  return verified;
}

function ignorable(evaluation: EvidenceEvaluation, row: EvidenceRow) {
  const { profile } = evaluation.inputs;
  const payload = JSON.parse(row.payload_json);
  if (payload.kind === "verify" && payload.meta && !matchesVerificationProfile(payload.meta, profile))
    return true;
  if (profile !== undefined && payload.kind !== "verify") return true;
  return (
    row.actor !== "tool" &&
    (payload.source === "manual" || (payload.kind === "verify" && payload.source !== "tool"))
  );
}

/** Scan historical receipts with the same evaluation and prior-pass observations. */
function scanOrigin(evaluation: EvidenceEvaluation, target: StageReceipt, narrowing: boolean): Origin {
  const { ledger, task, repo, branch, floor, before, freeze, windows, attachmentFloor, config, settings } =
    evaluation.inputs;
  const { cache, compatible } = evaluation;
  const targetFreeze = receiptFreeze(evaluation, target);
  const targetFloor = targetFreeze === freeze ? floor : (targetFreeze ?? 0) + 1;
  if (
    target.seq < targetFloor ||
    (target.meta.verification_scope === "phase" && !narrowing) ||
    !selection(evaluation, target).selected_stages.includes(target.result.stage) ||
    !matchesVerificationSelection(target.meta, selection(evaluation, target))
  )
    return { reason: "inputs_changed", rejection: { reason: "history_or_scope_ineligible" } };
  eventRows(evaluation);
  return scanVerificationOrigin(
    (cache.history ??= incrementalVerificationEvents(
      ledger.db,
      task,
      repo,
      branch,
      attachmentFloor + 1,
      before,
    )),
    target,
    targetFloor,
    windows,
    targetFreeze,
    (row) => ignorable(evaluation, row),
    (row) => validate(evaluation, row),
    compatible,
    (row) => cache.rejected.get(row.seq),
    cache.earlierOriginalPass,
    (id) => phaseStageClosure(config, settings.stages, [id]),
  );
}

function invalidation(evaluation: EvidenceEvaluation, seq: number, selectedStages: readonly string[]) {
  const { head } = evaluation.inputs;
  const candidate = eventRows(evaluation).find((entry) => entry.seq === seq);
  if (!candidate || candidate.sha !== head || !validate(evaluation, candidate)) return "verify";
  return subsequentInvalidation(evaluation, seq, selectedStages);
}

/** Shared cutoff scan, including historical checkpoints whose direct receipt was already validated. */
function subsequentInvalidation(
  evaluation: EvidenceEvaluation,
  seq: number,
  selectedStages: readonly string[],
) {
  const { head } = evaluation.inputs;
  const candidate = eventRows(evaluation).find((entry) => entry.seq === seq);
  if (!candidate || candidate.sha !== head) return "verify";
  for (const row of eventRows(evaluation)) {
    if (row.seq <= seq) break;
    if (ignorable(evaluation, row)) continue;
    const event = validate(evaluation, row);
    if (!event) {
      const payload = JSON.parse(row.payload_json);
      if (
        row.sha === head &&
        row.actor === "tool" &&
        payload.source === "tool" &&
        payload.status === "fail" &&
        payload.meta?.mode === "targeted" &&
        typeof payload.kind === "string" &&
        ["lint", "test", "build", "hurl"].includes(payload.kind)
      )
        return payload.kind;
      return "verify";
    }
    for (const id of selectedStages) {
      if (!event.selected.includes(id)) continue;
      const narrowed = event.receipt.meta.narrowed_stages?.find((entry) => entry.id === id);
      if (narrowed?.prior_pass_seq) continue;
      const result = event.results.find((entry) => entry.stage === id);
      if (!result || !realPass(result)) return "verify";
    }
  }
}

/** A new independent audit record may cite an intact execution after damaged older history. */
function independentAuditReceipt(evaluation: EvidenceEvaluation, seq: number) {
  const { ledger, task, head, taskEvents } = evaluation.inputs;
  const candidate = eventRows(evaluation, false).find((entry) => entry.seq === seq);
  const raw = taskEvents.find((event) => event.seq === seq);
  if (
    !candidate ||
    candidate.sha !== head ||
    !raw ||
    computeEntryHash(raw) !== raw.entry_hash ||
    raw.prev_hash !== taskEvents.find((event) => event.seq === seq - 1)?.entry_hash ||
    ledger.getTask(task)?.tip_hash !== taskEvents.at(-1)?.entry_hash ||
    eventRows(evaluation, false).some((row) => row.seq > seq && !ignorable(evaluation, row))
  )
    return false;
  const verified = validate(evaluation, candidate);
  return (
    !!verified &&
    verified.receipt.meta.verification_scope !== "phase" &&
    !verified.receipt.meta.narrowed_stages?.length &&
    verified.results.every((result) => realPass(result) && !hasReuseReference(result))
  );
}

function acceptsNarrowing(evaluation: EvidenceEvaluation, receipt: Receipt, entry: NarrowedStage) {
  if (!entry.prior_pass_seq || !entry.prior_pass_sha) return false;
  const result = {
    stage: entry.id,
    exit_code: 0,
    incremental_policy_sha256: entry.incremental_policy_sha256,
    incremental_execution_sha256: entry.incremental_execution_sha256,
  };
  const { source: origin } = find(evaluation, { ...receipt, result }, true);
  return !!origin && origin.seq === entry.prior_pass_seq && origin.sha === entry.prior_pass_sha;
}

/** A verifier instance is bound to one ledger snapshot and never reused across publication. */
export function incrementalEvidence(ledger: TaskReadAccess, context: IncrementalContext) {
  const evaluation = createEvidenceEvaluation(ledger, context);
  const { before, head, alwaysStages } = evaluation.inputs;
  const decision = originDecision(
    (target, narrowing) => find(evaluation, target, narrowing),
    before,
    head,
    alwaysStages,
  );

  return {
    acceptsNarrowing(meta: FullVerificationMeta, entry: NarrowedStage) {
      try {
        return acceptsNarrowing(evaluation, { seq: before, sha: head, meta }, entry);
      } catch {
        return false;
      }
    },
    invalidation: (seq: number, selectedStages: readonly string[]) =>
      invalidation(evaluation, seq, selectedStages),
    subsequentInvalidation: (seq: number, selectedStages: readonly string[]) =>
      subsequentInvalidation(evaluation, seq, selectedStages),
    independentAuditReceipt: (seq: number) => independentAuditReceipt(evaluation, seq),
    validReceipt(seq: number) {
      const row = eventRows(evaluation).find((entry) => entry.seq === seq);
      return !!row && row.sha === head && !!validate(evaluation, row);
    },
    decision,
    /** Return a reference to the original real execution, or require a fresh run. */
    candidate(
      id: string,
      proof: StageProof,
      meta: FullVerificationMeta,
      narrowing = false,
    ): VerificationStageResult | undefined {
      return decision(id, proof, meta, narrowing).candidate;
    },
    /** Recompute origin and compare the reference, rather than trusting producer claims. */
    accepts(meta: FullVerificationMeta, result: VerificationStageResult) {
      try {
        const { source: origin } = find(evaluation, { seq: before, sha: head, meta, result });
        return !!origin && result.reused_from_seq === origin.seq && result.reused_from_sha === origin.sha;
      } catch {
        return false;
      }
    },
  };
}
