import type { EvidenceSummary, Stage, TaskDetail } from "../contracts";
import type { Freshness } from "../../../src/ui/read-model/snapshot";

export interface Binding {
  repo: string | null;
  branch: string | null;
  head_sha: string | null;
  freeze_seq: number | null;
}

export interface Receipt extends Binding {
  seq: number;
  ts: string;
  status: string | null;
}

export interface TaskIdentity {
  task_id: string;
  title: string;
  status: string;
}

interface SpecRepository {
  repo: string;
  branch: string;
  amend_seq: number | null;
  evidence_floor_seq: unknown;
  review_floor_seq: unknown;
}

interface PhaseTarget {
  repo: string;
  branch: string;
  base_sha: string;
}
interface PhaseCheckpoint extends PhaseTarget {
  phase_id: string;
  seq: number;
  freeze_seq: number;
  checkpoint_sha: string;
  valid: boolean | null;
  reason?: string;
  review_seqs: number[];
  verification_seq: number;
}

export interface ReviewWaiver {
  waiver_id: string;
  review_seq: number;
  role: string;
  status: string;
  disposition?: string;
  risk?: string;
  reason?: string;
  revisit?: string;
  approval_seq?: number;
  effective?: boolean;
}

export interface ReviewRound extends Receipt {
  role: string | null;
  summary: string | null;
  report_status: string | null;
  open_issues: string[] | null;
  blocker: unknown;
  review_waivers: ReviewWaiver[] | null;
}

export interface ReviewGroup extends Binding {
  required_roles: string[] | null;
  recorded_roles: string[] | null;
  rounds: ReviewRound[] | null;
  result?: unknown;
}

interface VerificationStage {
  stage: string;
  status: string | null;
  reason: string | null;
  duration_ms: number | null;
  attempts: number | null;
  flaky_recovered: boolean | null;
  reused_from_sha: string | null;
  reused_from_seq?: number | null;
  blocked_by?: string[] | null;
  waiver_id?: string | null;
  exit_code?: number | null;
  non_inherited_reason: string | null;
  non_inherited_detail: string | null;
  verification_scope: string | null;
  verification_profile: string | null;
}

export interface VerifyRound extends Receipt {
  summary: string | null;
  verification_scope: string | null;
  verification_profile: string | null;
  selected_stages: string[] | null;
  stages: VerificationStage[] | null;
  selection: Array<{
    stage: string;
    status: string | null;
    reason: string | null;
    duration_ms?: number | null;
    prior_pass_seq?: number | null;
    prior_pass_sha?: string | null;
  }> | null;
}

interface PhaseRecord {
  phase_id: string;
  title: string;
  scope?: string;
  exit_criteria?: string[];
  status: string;
  start_seq: number;
  checkpoint_seq?: number;
  summary?: string;
  next?: string;
  freeze_seq: number | null;
  targets: PhaseTarget[];
}

export interface WorkflowData {
  closure?: import("../contracts").Closure;
  task: TaskIdentity & { endpoint: string; parent_task_id: string | null };
  parent: TaskIdentity | null;
  children: Array<
    TaskIdentity & {
      absorbed: string[];
      discarded: string[];
      pending: string[];
      pending_without_repos: boolean;
    }
  > | null;
  task_repos: Array<Binding & { base_sha: string | null; source: string }> | null;
  readiness: TaskDetail["readiness"];
  stages?: Stage[] | null;
  evidence_summary?: EvidenceSummary | null;
  attachment_evidence?: TaskDetail["attachment_evidence"] | null;
  spec: {
    state: string | null;
    freeze_seq: number | null;
    drift_detected: boolean | null;
    drifted_files: string[] | null;
    drifted_locked_tests: string[] | null;
    repos: SpecRepository[] | null;
  } | null;
  phase: {
    current: PhaseRecord | null;
    history?: PhaseRecord[] | null;
    targets?: Array<
      PhaseTarget & { effective_base_sha: string; review_floor_seq: number; error?: string }
    > | null;
    checkpoints: PhaseCheckpoint[] | null;
    pivots: Array<{
      from_phase_id: string;
      to_phase_id: string;
      reason: string;
      seq: number;
      superseded_decision_seqs: number[];
      invalidate_checkpoints: boolean;
    }> | null;
  } | null;
  review: ReviewGroup[] | null;
  verify: { latest: VerifyRound | null; history: VerifyRound[] | null } | null;
  ship: {
    endpoint: string | null;
    receipts: Array<Receipt & { stage: string; summary: string | null }> | null;
    stage: { state: string; missing: string[] | null } | null;
  } | null;
  gaps: {
    missing: string[] | null;
    approvals: Array<{ kind: string; id: string; status: string; title: string; ts: string | null }> | null;
    blockers: Array<{ blocker_id: string; status: string; summary: string; opened_at: string | null }> | null;
  } | null;
  freshness?: Freshness;
}
