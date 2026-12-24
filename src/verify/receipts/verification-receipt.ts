import { isOid } from "../../git/git";
import type { VerificationSelection } from "../execution/verification-selection";
import type { FailureFingerprint } from "../failure-parser/verification-fingerprint";

export interface FullVerificationMeta extends Partial<VerificationSelection> {
  mode?: string;
  review_task_id?: string;
  freeze_seq?: number;
  environment?: string;
  policy_sha256?: string;
  reuse_key?: string;
  startup_failure?: boolean;
  failed_phase?: string;
  stages?: unknown;
}

export interface VerificationStageResult {
  stage: string;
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
) {
  return meta &&
    freezeSeq !== null &&
    meta.mode === "all" &&
    meta.review_task_id === task &&
    meta.freeze_seq === freezeSeq
    ? meta
    : undefined;
}

/** Check that actual successful results cover all required stages in order. */
export function completedVerificationStages(results: unknown, stages: string[]): boolean {
  return stages.length > 0 && successfulStageResults(results, stages);
}

function successfulStageResults(results: unknown, stages: string[]): boolean {
  return (
    Array.isArray(results) &&
    results.length === stages.length &&
    stages.every(
      (stage, index) =>
        results[index]?.stage === stage && results[index]?.exit_code === 0 && !results[index]?.termination,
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
  selection?: VerificationSelection;
};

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
) {
  const matchesPolicy = policy !== undefined && policy === meta.policy_sha256;
  const stages = verificationReceiptStages(meta, configuredStages, expectation);
  const results = meta.stages;
  if (
    matchesPolicy &&
    configuredStages.length > 0 &&
    stages &&
    !meta.startup_failure &&
    !meta.failed_phase &&
    (status === "pass" || status === "fail") &&
    Array.isArray(results) &&
    results.some((result) => result?.waiver_id)
  ) {
    return results.length === stages.length &&
      stages.length > 0 &&
      stages.every((stage, index) => {
        const result = results[index] as VerificationStageResult | undefined;
        return (
          result?.stage === stage &&
          (result.exit_code === 0
            ? !result.termination
            : Number.isInteger(result.exit_code) && result.waiver_id && acceptsWaiver?.(result))
        );
      })
      ? "pass"
      : "fail";
  }
  if (status === "fail" && (matchesPolicy || (meta.startup_failure && !meta.policy_sha256))) return "fail";
  if (
    status === "pass" &&
    matchesPolicy &&
    configuredStages.length > 0 &&
    stages &&
    !meta.startup_failure &&
    !meta.failed_phase &&
    successfulStageResults(results, stages)
  )
    return "pass";
}
