import type { EvidenceAdvancement } from "../../src/ledger/advancement-facts/projection";
import type { MarkdownNode } from "../../src/ui/markdown/nodes";

export type Topic = "ledger.milestone" | "approval.changed" | "instance.health" | "session.activity";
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

export type ArtifactScope = "spec" | "run";
export interface ArtifactNode {
  path: string;
  name: string;
  kind: "file" | "directory";
  children?: ArtifactNode[];
}
export type ArtifactTree = Record<ArtifactScope, ArtifactNode[]>;
export interface ArtifactText {
  markdown?: MarkdownNode[];
  scope: ArtifactScope;
  path: string;
  text: string;
  truncated: boolean;
}

export interface ArtifactImage {
  scope: ArtifactScope;
  path: string;
  kind: "image";
  mime_type: string;
  size_bytes: number;
}

export type ArtifactPreview = ArtifactText | ArtifactImage;

export interface LedgerEvent {
  seq: number;
  event_type: string;
  ts: string;
  status: string | null;
  payload: unknown;
  [column: string]: unknown;
}

export interface EventPage {
  events: LedgerEvent[];
  next_cursor: string | number | null;
}

export interface ChainVerification {
  ok: boolean;
  checked_tasks: number;
  checked_events: number;
  errors: unknown[];
}

export interface SessionNode {
  session_id: string;
  parent_session_id: string | null;
  role: string | null;
  model: string | null;
  effort: string | null;
  status: "running" | "completed" | "aborted" | "archived" | "unknown";
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  turns: number | null;
  tool_calls: number | null;
  encrypted_count: number | null;
  usage: {
    uncached_input_tokens: number | null;
    cached_input_tokens: number | null;
    output_tokens: number | null;
    total_tokens: number | null;
    cache_hit_rate: number | null;
  };
  estimated_cost_usd?: number | null;
  subtree?: { usage: SessionNode["usage"]; estimated_cost_usd: number | null };
  transcript_available: boolean | null;
}

export interface SessionList {
  task_id: string;
  source: "live" | "archive" | "mixed";
  sessions: SessionNode[];
  warnings: string[];
}

export type TranscriptKind = "all" | "messages" | "tools" | "errors";

export interface StructuredItem {
  line: number;
  turn_index: number | null;
  ts: string | null;
  kind: "user_message" | "agent_message" | "tool_call" | "lifecycle";
  reasoning_count?: number;
  text?: string;
  markdown?: MarkdownNode[];
  tool_name?: string;
  arguments?: unknown;
  output?: unknown;
  failed?: boolean;
  truncated: boolean;
}

export interface RawItem {
  line: number;
  ts: string | null;
  type: string;
  payload: unknown;
  truncated: boolean;
}

export interface StructuredPage {
  items: StructuredItem[];
  next_cursor: string | null;
  total_encrypted: number;
  warnings: string[];
}

export interface RawPage {
  items: RawItem[];
  next_cursor: string | null;
}

export type ChangeMode = "range" | "commit" | "working";

export interface ChangedFile {
  path: string;
  old_path: string | null;
  status: "A" | "M" | "D" | "R" | "C" | "T" | "U";
  added: number | null;
  deleted: number | null;
  binary: boolean;
  locked_test: boolean;
  restricted_path: boolean;
}

export interface ChangeList {
  task_id: string;
  available: boolean;
  repos: { repo: string; branch: string | null }[];
  selected: {
    repo: string;
    branch: string | null;
    base_sha: string | null;
    head_sha: string | null;
    mode: ChangeMode;
    commit: string | null;
    working_available: boolean;
    working_unavailable_reason: string | null;
  } | null;
  commits: { sha: string; title: string }[];
  files: ChangedFile[];
  totals: { files: number; added: number; deleted: number };
  warnings: string[];
}

export interface DiffLine {
  type: "context" | "delete" | "add" | "no-newline";
  old_line: number | null;
  new_line: number | null;
  text: string;
}

export interface DiffHunk {
  old_start: number;
  old_count: number;
  new_start: number;
  new_count: number;
  lines: DiffLine[];
}

export interface FileDiff
  extends Pick<ChangedFile, "path" | "old_path" | "status" | "added" | "deleted" | "binary"> {
  available: boolean;
  repo: string;
  mode: ChangeMode;
  base_sha: string | null;
  head_sha: string | null;
  commit: string | null;
  truncated: boolean;
  hunks: DiffHunk[];
  warnings: string[];
}

export interface CostUsage {
  input_tokens: number | null;
  cached_input_tokens: number | null;
  uncached_input_tokens: number | null;
  cache_write_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_tokens: number | null;
  cache_hit_rate: number | null;
}

export interface Rework {
  review_records?: number;
  review_rounds?: number | null;
  review_blocked: number;
  review_incomplete: number;
  verify_failures: number;
  test_failures: number;
  lint_failures: number;
  build_failures: number;
  spec_amendments: number;
}

export interface CostReport {
  usage?: CostUsage | null;
  estimated_cost: number | null;
  coverage: {
    matched_tasks: number;
    readable_summaries: number;
    missing_summaries: number;
    damaged_summaries: number;
    partial_summaries: number;
    unknown_creation_time: number;
    no_rollout_summaries: number;
  };
  by_role?: Record<string, CostUsage | null> | null;
  by_stage?: Record<string, CostUsage | null> | null;
  by_model?: Record<string, CostUsage | null> | null;
  since_at: string | null;
  warnings: string[];
}

export interface InstanceCost extends CostReport {
  days: number | "all";
  rework_top: { task_id: string; score: number; rework: Rework }[];
}

interface RollupMetrics {
  usage: CostUsage | null;
  estimated_cost_usd: number | null;
  billing_usage_incomplete: boolean;
  rework: Rework | null;
}

interface RollupTask extends RollupMetrics {
  task_id: string;
  title: string;
  status: TaskStatus;
  audit_status: "complete" | "partial" | "no_rollout" | "live" | "missing" | "damaged";
  warnings?: string[];
}

/** A parent's rows describe individual audits. Only total carries de-duplicated usage. */
export interface CostRollup {
  parent: RollupTask;
  children: Array<
    RollupTask & {
      absorption_status: {
        absorbed: string[];
        discarded: string[];
        pending: string[];
        pending_close: boolean;
      };
    }
  >;
  total: RollupMetrics &
    Pick<CostReport, "by_role" | "by_stage" | "by_model"> & {
      child_count: number;
      covered_child_count: number;
    };
  warnings: string[];
}

export interface TaskCost extends CostReport {
  rollup?: CostRollup;
  task_id: string;
  rework?: Rework;
  shared_session?: boolean;
  overlapping_tasks?: string[];
}
