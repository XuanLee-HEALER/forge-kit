import { validVerificationRetries } from "./verification-retries";
import { isOid } from "../git/git";
import type { VerificationSelection } from "./stage-selection";
import type { FailureFingerprint } from "./verification-fingerprint";

export interface FullVerificationMeta extends Partial<VerificationSelection> {
  mode?: string;
  verification_scope?: "phase" | "full";
  phase_id?: string;
  phase_start_seq?: number;
  requested_stages?: string[];
  review_task_id?: string;
  freeze_seq?: number;
  environment?: string;
  policy_sha256?: string;
  reuse_key?: string;
  startup_failure?: boolean;
  failed_phase?: string;
  stages?: unknown;
  offline?: boolean;
  fixture_sha256?: Record<string, string>;
  blocked_stages?: BlockedStage[];
}

export interface BlockedStage {
  id: string;
  reason: "dependency_failed";
  blocked_by: string[];
}

export type VerificationBlockedStage = BlockedStage;

export interface VerificationStageResult {
  stage: string;
  kind?: "verify" | "lint" | "test" | "build" | "hurl";
  action?: string;
  command?: string[];
  options_sha256?: string;
  reused?: true;
  reused_from_sha?: string;
  reused_from_seq?: number;
  incremental_policy_sha256?: string;
  incremental_execution_sha256?: string;
  attempts?: number;
  flaky_recovered?: true;
  exit_code: number;
  termination?: string;
  output_sha256?: string;
  output_boundary?: { version: number; sha256: string; checkout?: string };
  log_path?: string;
  failure_fingerprint?: FailureFingerprint;
  /** Retain the input-limit outcome when the failed log is no longer available for replay. */
  failure_parser_input_over_limit?: true;
  waiver_id?: string;
  waiver_approval_seq?: number;
  targeted_seq?: number;
}

export function currentVerificationMeta(
  meta: FullVerificationMeta | undefined,
  task: string,
  freezeSeq: number | null,
  allowPhase = false,
) {
  return meta &&
    freezeSeq !== null &&
    meta.mode === "all" &&
    (meta.verification_scope === "phase"
      ? allowPhase
      : (meta.verification_scope === undefined || meta.verification_scope === "full") &&
        !["phase_id", "phase_start_seq", "requested_stages"].some((key) => Object.hasOwn(meta, key))) &&
    meta.review_task_id === task &&
    meta.freeze_seq === freezeSeq
    ? meta
    : undefined;
}

/** Check that actual successful results cover all required stages in order. */
export function completedVerificationStages(
  results: unknown,
  stages: string[],
  meta?: FullVerificationMeta,
  retries?: ReadonlyMap<string, number>,
): boolean {
  return (
    stages.length > 0 &&
    new Set(stages).size === stages.length &&
    (!meta ||
      (!meta.startup_failure && !meta.failed_phase && recordedBlockedStages(meta, stages)?.length === 0)) &&
    successfulStageResults(results, stages, meta, retries)
  );
}

function successfulStageResults(
  results: unknown,
  stages: string[],
  meta?: FullVerificationMeta,
  retries?: ReadonlyMap<string, number>,
): boolean {
  const incremental = requiresIncrementalProof(meta, results);
  return (
    Array.isArray(results) &&
    results.length === stages.length &&
    stages.every(
      (stage, index) =>
        results[index]?.stage === stage &&
        results[index]?.exit_code === 0 &&
        normalTermination(results[index]) &&
        validVerificationRetries(results[index], retries) &&
        !hasReuseReference(results[index]) &&
        validExecutionProof(results[index], incremental, meta) &&
        !hasWaiverWitness(results[index]) &&
        !hasFailureWitness(results[index]),
    )
  );
}

/** Recognize partial new records so they cannot fall back to historical rules. */
export function hasVerificationSelection(meta: FullVerificationMeta) {
  return ["base_sha", "changed_files_sha256", "selected_stages", "skipped_stages"].some((key) =>
    Object.hasOwn(meta, key),
  );
}

/** Check the recorded choice and immutable path binding against the independently resolved policy input. */
export function matchesVerificationSelection(
  meta: FullVerificationMeta,
  expected: VerificationSelection | undefined,
) {
  const { selected_stages, skipped_stages } = meta;
  return (
    !!expected &&
    meta.base_sha === expected.base_sha &&
    meta.changed_files_sha256 === expected.changed_files_sha256 &&
    Array.isArray(selected_stages) &&
    selected_stages.length === expected.selected_stages.length &&
    expected.selected_stages.every((id, index) => selected_stages[index] === id) &&
    Array.isArray(skipped_stages) &&
    skipped_stages.length === expected.skipped_stages.length &&
    expected.skipped_stages.every(({ id, reason }, index) => {
      const entry = skipped_stages[index];
      return entry?.id === id && entry.reason === reason && Object.keys(entry).length === 2;
    })
  );
}

/** Parse the recorded selection for history display. This does not attest it against the current Git input. */
export function recordedVerificationSelection(meta: FullVerificationMeta) {
  const { base_sha, changed_files_sha256, selected_stages, skipped_stages } = meta;
  if (
    typeof base_sha !== "string" ||
    !isOid(base_sha) ||
    typeof changed_files_sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(changed_files_sha256) ||
    !Array.isArray(selected_stages) ||
    !Array.isArray(skipped_stages) ||
    !selected_stages.every((id) => typeof id === "string" && id) ||
    !skipped_stages.every(
      (entry) =>
        typeof entry?.id === "string" &&
        entry.id &&
        entry.reason === "no_matching_changes" &&
        Object.keys(entry).length === 2,
    )
  )
    return;
  const ids = [...selected_stages, ...skipped_stages.map(({ id }) => id)];
  if (ids.length && new Set(ids).size === ids.length)
    return { base_sha, changed_files_sha256, selected_stages, skipped_stages, ids };
}

export type VerificationExpectation = {
  conditional?: boolean;
  retries?: ReadonlyMap<string, number>;
  acceptsWaiver?: (result: VerificationStageResult) => boolean;
  selection?: VerificationSelection;
  dependencies?: ReadonlyMap<string, readonly string[]>;
  failFast?: boolean;
  acceptsReuse?: (result: VerificationStageResult) => boolean;
};

/** Partial references are never interpreted as real execution. */
export function hasReuseReference(result: VerificationStageResult) {
  return ["reused", "reused_from_sha", "reused_from_seq"].some((key) => Object.hasOwn(result, key));
}

export function validIncrementalProof(result: VerificationStageResult) {
  return [result.incremental_policy_sha256, result.incremental_execution_sha256].every(
    (digest) => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest),
  );
}

/** Detect the receipt format before validating individual entries, including incomplete references. */
function requiresIncrementalProof(meta: FullVerificationMeta | undefined, results: unknown) {
  return (
    (meta !== undefined && meta.verification_scope !== "phase" && Object.hasOwn(meta, "offline")) ||
    (Array.isArray(results) &&
      results.some((result) => result && (hasReuseReference(result) || hasIncrementalProof(result))))
  );
}

function hasIncrementalProof(result: VerificationStageResult) {
  return ["incremental_policy_sha256", "incremental_execution_sha256"].some((key) =>
    Object.hasOwn(result, key),
  );
}

/** Incremental executions carry runner and output witnesses. Directed phase runs carry runner witnesses only. */
function validExecutionProof(
  result: VerificationStageResult,
  incremental: boolean,
  meta?: FullVerificationMeta,
) {
  if (!incremental && !(meta && Object.hasOwn(meta, "offline"))) return true;
  return (
    (!incremental || validIncrementalProof(result)) &&
    result.kind === "verify" &&
    typeof result.action === "string" &&
    !!result.action &&
    Array.isArray(result.command) &&
    result.command.length === 4 &&
    result.command[0] === "forge" &&
    result.command[1] === "instance" &&
    result.command[2] === "run" &&
    result.command[3] === result.stage &&
    [result.options_sha256, result.output_sha256].every(
      (digest) => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest),
    )
  );
}

function validReuseReference(result: VerificationStageResult) {
  return (
    result.reused === true &&
    typeof result.reused_from_sha === "string" &&
    isOid(result.reused_from_sha) &&
    Number.isSafeInteger(result.reused_from_seq) &&
    result.reused_from_seq! > 0 &&
    result.exit_code === 0 &&
    validIncrementalProof(result) &&
    Object.keys(result).every((key) =>
      [
        "stage",
        "exit_code",
        "reused",
        "reused_from_sha",
        "reused_from_seq",
        "incremental_policy_sha256",
        "incremental_execution_sha256",
      ].includes(key),
    )
  );
}

function normalTermination(result: VerificationStageResult) {
  return result.termination === undefined || result.termination === "";
}

function hasWaiverWitness(result: VerificationStageResult) {
  return ["waiver_id", "waiver_approval_seq", "targeted_seq"].some((key) => Object.hasOwn(result, key));
}

function hasFailureWitness(result: VerificationStageResult) {
  return ["output_boundary", "failure_fingerprint", "failure_parser_input_over_limit"].some((key) =>
    Object.hasOwn(result, key),
  );
}

/** Parse ordered dependency-blocked entries; omitted metadata is the historical empty list. */
export function recordedBlockedStages(
  meta: FullVerificationMeta,
  selectedStages: string[],
): BlockedStage[] | undefined {
  if (!Object.hasOwn(meta, "blocked_stages")) return [];
  const blocked = meta.blocked_stages;
  if (!Array.isArray(blocked)) return;
  const positions = new Map(selectedStages.map((id, index) => [id, index]));
  let previous = -1;
  for (const entry of blocked) {
    const position = positions.get(entry?.id);
    if (
      position === undefined ||
      position <= previous ||
      entry.reason !== "dependency_failed" ||
      Object.keys(entry).length !== 3 ||
      !Array.isArray(entry.blocked_by) ||
      !entry.blocked_by.length ||
      new Set(entry.blocked_by).size !== entry.blocked_by.length ||
      entry.blocked_by.some((id) => (positions.get(id) ?? Infinity) >= position)
    )
      return;
    previous = position;
  }
  return blocked;
}

/** Validate ordered actual stage results and dependency skips before trusting any stage evidence. */
export function verificationStageResults(
  meta: FullVerificationMeta,
  selectedStages: string[],
  expectation?: VerificationExpectation,
): VerificationStageResult[] | undefined {
  return parseVerificationStages(
    meta,
    selectedStages,
    expectation,
    requiresIncrementalProof(meta, meta.stages),
  );
}

/** Read failed execution facts without admitting a missing parser binding as passing evidence. */
export function verificationStageFacts(
  status: string,
  meta: FullVerificationMeta,
  selectedStages: string[],
  expectation?: VerificationExpectation,
): VerificationStageResult[] | undefined {
  const unboundFailure =
    status === "fail" &&
    typeof meta.offline === "boolean" &&
    !Object.hasOwn(meta, "reuse_key") &&
    Array.isArray(meta.stages) &&
    !meta.stages.some((result) => result && (hasReuseReference(result) || hasIncrementalProof(result)));
  return parseVerificationStages(
    meta,
    selectedStages,
    expectation,
    !unboundFailure && requiresIncrementalProof(meta, meta.stages),
  );
}

function parseVerificationStages(
  meta: FullVerificationMeta,
  selectedStages: string[],
  expectation: VerificationExpectation | undefined,
  incremental: boolean,
): VerificationStageResult[] | undefined {
  const blocked = recordedBlockedStages(meta, selectedStages);
  if (!blocked || !Array.isArray(meta.stages) || new Set(selectedStages).size !== selectedStages.length)
    return;
  const positions = new Map(selectedStages.map((id, index) => [id, index]));
  const blockedByStage = new Map(blocked.map((entry) => [entry.id, entry]));
  const actual = new Map<string, VerificationStageResult>();
  let previous = -1;
  for (const result of meta.stages) {
    const position = positions.get(result?.stage);
    if (
      position === undefined ||
      position <= previous ||
      blockedByStage.has(result.stage) ||
      !Number.isInteger(result.exit_code) ||
      !validVerificationRetries(result, expectation?.retries) ||
      (hasReuseReference(result)
        ? !validReuseReference(result)
        : !validExecutionProof(result, incremental, meta)) ||
      (result.termination !== undefined && typeof result.termination !== "string") ||
      (result.exit_code === 0 && normalTermination(result) && hasFailureWitness(result)) ||
      (hasWaiverWitness(result) &&
        (result.exit_code === 0 ||
          !normalTermination(result) ||
          typeof result.waiver_id !== "string" ||
          !result.waiver_id ||
          !Number.isSafeInteger(result.waiver_approval_seq) ||
          (result.targeted_seq !== undefined && !Number.isSafeInteger(result.targeted_seq))))
    )
      return;
    actual.set(result.stage, result);
    previous = position;
  }
  const failed = new Set<string>();
  let unvisited = false;
  for (const id of selectedStages) {
    const result = actual.get(id);
    const entry = blockedByStage.get(id);
    if (!result && !entry) unvisited = true;
    else if (unvisited) return;
    if (entry && entry.blocked_by.some((upstream) => !failed.has(upstream))) return;
    if (expectation?.dependencies) {
      const blockers = (expectation.dependencies.get(id) ?? []).filter((upstream) => failed.has(upstream));
      if (result && blockers.length) return;
      if (
        entry &&
        (blockers.length !== entry.blocked_by.length ||
          blockers.some((upstream, index) => upstream !== entry.blocked_by[index]))
      )
        return;
    }
    if (
      entry ||
      (result &&
        (result.exit_code !== 0 || !normalTermination(result)) &&
        !(result.waiver_id && (expectation?.acceptsWaiver ? expectation.acceptsWaiver(result) : true)))
    )
      failed.add(id);
    if (expectation?.failFast && failed.has(id)) {
      if (
        selectedStages
          .slice(positions.get(id)! + 1)
          .some((later) => actual.has(later) || blockedByStage.has(later))
      )
        return;
      break;
    }
  }
  return meta.stages;
}

/** Resolve the stages that a new receipt must cover, or admit an eligible historical shape. */
export function verificationReceiptStages(
  meta: FullVerificationMeta,
  configuredStages: string[],
  expectation?: VerificationExpectation,
) {
  if (hasVerificationSelection(meta)) {
    const expected = expectation?.selection;
    if (expected && matchesVerificationSelection(meta, expected)) return expected.selected_stages;
    return;
  }
  if (!expectation?.conditional) return configuredStages;
}

/** Validate evidence against the full configuration and the independently computed selection. */
export function fullVerificationStatus(
  status: string,
  meta: FullVerificationMeta,
  configuredStages: string[],
  policy: string | undefined,
  acceptsWaiver?: (result: VerificationStageResult) => boolean,
  expectation?: VerificationExpectation,
): "pass" | "fail" | undefined {
  const matchesPolicy = policy !== undefined && policy === meta.policy_sha256;
  if (!matchesPolicy)
    return status === "fail" && meta.startup_failure && !meta.policy_sha256 ? "fail" : undefined;
  if (status !== "pass" && status !== "fail") return;
  // A well-formed receipt for another immutable input is inapplicable; malformed
  // evidence bound to this input remains a failed witness.
  if (status === "pass" && expectation?.selection) {
    const recorded = recordedVerificationSelection(meta);
    if (
      recorded &&
      (recorded.base_sha !== expectation.selection.base_sha ||
        recorded.changed_files_sha256 !== expectation.selection.changed_files_sha256)
    )
      return;
  }
  const stages = verificationReceiptStages(meta, configuredStages, expectation);
  if (!stages || !configuredStages.length || meta.startup_failure || meta.failed_phase) return "fail";
  const acceptedWaivers = new Set<VerificationStageResult>();
  const results = verificationStageResults(meta, stages, {
    ...expectation,
    acceptsWaiver: (result) => {
      if (!acceptsWaiver?.(result)) return false;
      acceptedWaivers.add(result);
      return true;
    },
  });
  if (!results) return "fail";
  let usedWaiver = false;
  let successful = results.length === stages.length && recordedBlockedStages(meta, stages)?.length === 0;
  for (const result of results) {
    if (hasReuseReference(result) && !expectation?.acceptsReuse?.(result)) successful = false;
    else if (!normalTermination(result)) successful = false;
    else if (result.exit_code !== 0) {
      usedWaiver ||= !!result.waiver_id;
      if (!acceptedWaivers.has(result)) successful = false;
    }
  }
  return successful && (status === "pass" || usedWaiver) ? "pass" : "fail";
}

/** Admit the recorded execution shape independently of whether the whole run succeeded. */
export function verificationEventResults(
  status: string,
  meta: FullVerificationMeta,
  configuredStages: string[],
  policy: string,
  expectation: VerificationExpectation,
) {
  if (policy !== meta.policy_sha256 || meta.startup_failure || meta.failed_phase) return;
  const stages = verificationReceiptStages(meta, configuredStages, expectation);
  if (!stages) return;
  const results = verificationStageFacts(status, meta, stages, expectation);
  const blocked = recordedBlockedStages(meta, stages);
  if (!results || !blocked) return;
  let failed = blocked.length > 0;
  for (const result of results) {
    if (hasReuseReference(result) && !expectation.acceptsReuse?.(result)) return;
    if (hasWaiverWitness(result) && !expectation.acceptsWaiver?.(result)) return;
    if (!normalTermination(result) || (result.exit_code !== 0 && !result.waiver_id)) failed = true;
  }
  const complete = results.length + blocked.length === stages.length;
  if (!complete && (!expectation.failFast || !failed)) return;
  if (status === "pass" && complete && !failed) return results;
  if (status === "fail" && (failed || results.some((result) => result.waiver_id))) return results;
}
