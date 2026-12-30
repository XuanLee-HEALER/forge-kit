import type { VerificationSelection } from "./stage-selection";
import type { FailureFingerprint } from "./verification-fingerprint";

export interface NarrowedStage {
  id: string;
  reason: string;
  duration_ms?: 0;
  prior_pass_seq?: number;
  prior_pass_sha?: string;
  incremental_policy_sha256?: string;
  incremental_execution_sha256?: string;
}

export interface FullVerificationMeta extends Partial<VerificationSelection> {
  mode?: string;
  verification_profile?: string;
  narrowed_stages?: NarrowedStage[];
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
  duration_ms?: 0;
}

export type VerificationBlockedStage = BlockedStage;

export type NonInheritedReason =
  | "no_reuse_flag"
  | "always_stage"
  | "no_prior_receipt"
  | "no_prior_receipt_in_freeze"
  | "dependency_reexecuted"
  | "affected_paths_changed"
  | "unconditional_cross_commit"
  | "policy_or_execution_changed"
  | "prior_stage_not_passed"
  | "history_or_scope_ineligible";

export interface NonInheritedDiagnostic {
  non_inherited_reason: NonInheritedReason;
  non_inherited_detail?: string;
}

export interface VerificationStageResult extends Partial<NonInheritedDiagnostic> {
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
  duration_ms?: number;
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
