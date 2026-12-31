import type { EvidenceAdvancement } from "../../../src/ledger/advancement-facts/projection";

export type StageState = "unfrozen" | "in_progress" | "pass" | "fail" | "insufficient" | "not_applicable";
export type StageId = "spec" | "review" | "verify" | "ship";
export type TaskStatus = "OPEN" | "HANDED_OFF" | "CLOSED" | "CANCELLED" | "ABANDONED";

export interface Instance {
  id: string;
  name: string;
  root: string;
  online: boolean | null;
  active_task_count: number | null;
  kit_version: string | null;
  unavailable_reason: string | null;
}

export interface Task {
  task_id: string;
  /** Direct parent, or null for top-level tasks and read-only v6 ledgers. */
  parent_task_id: string | null;
  title: string;
  status: TaskStatus;
  endpoint: string;
  verification_depth: string;
  open_blockers: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export type TaskIdentity = Pick<Task, "task_id" | "title" | "status">;

export interface ChildTask extends TaskIdentity {
  endpoint: string;
  created_at: string;
  closed_at: string | null;
  absorbed: string[];
  discarded: string[];
  pending: string[];
  pending_without_repos: boolean;
}

interface EvidenceReceipt {
  repo: string;
  branch: string;
  sha: string;
  ts: string;
  freeze_seq: number | null;
  role: string | null;
  stage_diagnostics?: Array<{ stage: string; non_inherited_reason: string; non_inherited_detail?: string }>;
}

export type EvidenceKind = "review" | "verify" | "fat";
export interface EvidenceHistory {
  state: "fresh" | "stale" | "none" | "archived" | "passed" | "failed" | "incomplete" | "not_applicable";
  pass_count: number;
  latest_pass: EvidenceReceipt | null;
  latest_failure: (EvidenceReceipt & { summary: string | null }) | null;
  reason:
    | "different_head"
    | "different_freeze"
    | "current_unverified"
    | "partial"
    | "failed"
    | "no_evidence"
    | null;
}
export type EvidenceSummary = Record<EvidenceKind | "overall", EvidenceHistory>;

export interface Closure {
  status: "available" | "missing" | "unavailable";
  captured_at: string | null;
  endpoint: string | null;
  force_incomplete: boolean;
  force_reason: string | null;
}

export interface OverviewTask extends Task {
  child_count: number;
  open_child_count: number;
  pending_absorb_count: number;
  evidence_summary: EvidenceSummary;
  closure?: Closure;
}

interface Binding {
  repo: string;
  branch: string;
  head_sha: string | null;
  freeze_seq: number | null;
}

export interface StageAttachment extends Binding {
  state: StageState;
  missing: string[];
}

export interface Stage {
  id: StageId;
  state: StageState;
  missing: string[];
  attachments: StageAttachment[];
}

interface ReadinessResult {
  ready: boolean;
  missing: string[];
  hasExplicitFailure: boolean;
  recordedReviewRoles: unknown[];
  required_review_roles: string[] | null;
  baseline_waivers: unknown[];
  required_evidence?: unknown[];
  evidence_waivers?: unknown[];
  review_waivers?: AppliedReviewWaiver[];
}

interface AppliedReviewWaiver {
  waiver_id: string;
  review_seq: number;
  role: string;
  status: "APPROVED";
}

interface Readiness {
  state: string;
  missing: string[];
  attachments: Array<Binding & { state: string; result: ReadinessResult | null; reason: string | null }>;
}

export interface Attention {
  kind: "runbook" | "fast_track" | "blocker" | "spec_drift" | "release";
  id: string;
  task_id: string | null;
  status: string;
  title: string;
  ts: string | null;
}

export interface Overview {
  instance: Instance;
  doctor: {
    status: "healthy" | "warning" | "unavailable" | "unknown";
    scope: string;
    checked_at: string;
    issues: Array<{ level: string; check: string; message: string }>;
  };
  attention: Attention[];
  active_tasks: Array<OverviewTask & { stages: Stage[]; gap_count: number; readiness: Readiness }>;
  archived_tasks: Array<
    OverviewTask & { stages?: Stage[]; gap_count?: number; readiness?: Readiness | null }
  >;
}

export interface Milestone {
  task_id: string;
  seq: number;
  event_type: string;
  kind: string | null;
  status: string | null;
  ts: string;
  repo: string | null;
  branch: string | null;
  sha: string | null;
  summary: string | null;
}

export type AdvancementObservation = Omit<EvidenceAdvancement, "valid" | "accepted"> & {
  witness: "current" | "close" | "ship" | "unchecked";
  valid: boolean | null;
  accepted: boolean | null;
};

interface PhaseTarget {
  repo: string;
  branch: string;
  base_sha: string;
}

interface PhaseRecord {
  phase_id: string;
  title: string;
  status: "ACTIVE" | "CHECKPOINTED" | "PIVOTED";
  scope?: string;
  exit_criteria: string[];
  targets: PhaseTarget[];
  summary?: string;
  next?: string;
}

export interface PhaseProjection {
  current: PhaseRecord;
  history: PhaseRecord[];
  targets: Array<
    PhaseTarget & {
      effective_base_sha: string;
      chain: Array<
        PhaseTarget & {
          phase_id: string;
          seq: number;
          checkpoint_sha: string;
          valid: boolean;
          reason?: string;
        }
      >;
    }
  >;
  pivots: Array<{
    from_phase_id: string;
    to_phase_id: string;
    reason: string;
    superseded_decision_seqs: number[];
    invalidate_checkpoints: boolean;
    seq: number;
  }>;
}

export interface TaskDetail {
  phase?: PhaseProjection;
  task: Task;
  parent: TaskIdentity | null;
  children: ChildTask[];
  evidence_summary: EvidenceSummary;
  closure?: Closure;
  attachment_evidence: Array<Pick<Binding, "repo" | "branch"> & { evidence_summary: EvidenceSummary }>;
  task_repos: Array<Omit<Binding, "freeze_seq"> & { base_sha: string | null; worktree: string | null }>;
  readiness: Readiness | null;
  evidence_advancements?: AdvancementObservation[];
  spec: {
    ssot_confirmed?: boolean;
    ssot_confirmed_seq?: number | null;
    ssot_confirmed_sha256?: string | null;
    state: string | null;
    freeze_seq: number | null;
    drift_detected: boolean;
    spec_dir?: string | null;
    locked_test_globs?: string[];
    locked_test_files: Record<string, unknown>;
    drifted_locked_tests: string[];
    drifted_files: string[];
    amend_reason: string | null;
    stale_stages: string[];
  } | null;
  assumptions: unknown;
  tech_stack: unknown;
  reviews: Array<
    Binding & {
      required: string[] | null;
      recorded: string[] | null;
      review_waivers?: AppliedReviewWaiver[];
      result?: Array<Evidence & { role: string | null }>;
    }
  >;
  verification: Evidence[];
  delivery: Evidence[];
  approvals: Attention[];
  milestones: Milestone[];
  stages: Stage[];
}

export interface Evidence extends Binding {
  verification_profile?: string;
  prior_pass_seq?: number;
  prior_pass_sha?: string;
  stage: string;
  status: string;
  blocked_by?: string[];
  reused?: true;
  reused_from_sha?: string;
  reused_from_seq?: number;
  duration_ms?: number | null;
  attempts?: number;
  flaky_recovered?: true;
  non_inherited_reason?: string;
  non_inherited_detail?: string;
  waiver_id?: string;
  exit_code?: number | null;
  seq: number;
  ts: string;
  summary: string | null;
}
