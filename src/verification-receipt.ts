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

export function currentVerificationMeta(meta: FullVerificationMeta | undefined, task: string, freezeSeq: number | null) {
  return meta && freezeSeq !== null && meta.mode === "all" &&
    meta.review_task_id === task && meta.freeze_seq === freezeSeq ? meta : undefined;
}

export function completedVerificationStages(results: unknown, stages: string[]): boolean {
  return stages.length > 0 && Array.isArray(results) && results.length === stages.length &&
    stages.every((stage, index) => results[index]?.stage === stage && results[index]?.exit_code === 0);
}

export function fullVerificationStatus(status: string, meta: FullVerificationMeta, stages: string[], policy: string | undefined) {
  const matchesPolicy = policy !== undefined && policy === meta.policy_sha256;
  if (status === "fail" && (matchesPolicy || (meta.startup_failure && !meta.policy_sha256))) return "fail";
  if (status === "pass" && matchesPolicy && completedVerificationStages(meta.stages, stages)) return "pass";
}
