import type { FailureFingerprint } from "../failure-parser/verification-fingerprint";

export interface FullVerificationMeta {
  mode?: string;
  review_task_id?: string;
  freeze_seq?: number;
  environment?: string;
  policy_sha256?: string;
  reuse_key?: string;
  startup_failure?: boolean;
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

export function completedVerificationStages(results: unknown, stages: string[]): boolean {
  return (
    stages.length > 0 &&
    Array.isArray(results) &&
    results.length === stages.length &&
    stages.every(
      (stage, index) =>
        results[index]?.stage === stage && results[index]?.exit_code === 0 && !results[index]?.termination,
    )
  );
}

export function fullVerificationStatus(
  status: string,
  meta: FullVerificationMeta,
  stages: string[],
  policy: string | undefined,
  acceptsWaiver?: (result: VerificationStageResult) => boolean,
) {
  const matchesPolicy = policy !== undefined && policy === meta.policy_sha256;
  const results = meta.stages;
  if (
    matchesPolicy &&
    !meta.startup_failure &&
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
  if (status === "pass" && matchesPolicy && completedVerificationStages(meta.stages, stages)) return "pass";
}
