export type Topic = "ledger.milestone" | "approval.changed" | "instance.health";
export type StageState = "unfrozen" | "in_progress" | "pass" | "fail" | "insufficient";
export type StageId = "spec" | "impl" | "review" | "verify" | "ship";
export type TaskStatus = "OPEN" | "HANDED_OFF" | "CLOSED" | "CANCELLED";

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
  title: string;
  status: TaskStatus;
  endpoint: string;
  verification_depth: string;
  open_blockers: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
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
  required_evidence: unknown[];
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
  active_tasks: Array<Task & { stages: Stage[]; gap_count: number; readiness: Readiness }>;
  archived_tasks: Task[];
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

export interface TaskDetail {
  task: Task;
  task_repos: Array<Omit<Binding, "freeze_seq"> & { base_sha: string | null; worktree: string | null }>;
  readiness: Readiness;
  spec: {
    state: string;
    freeze_seq: number | null;
    drift_detected: boolean;
    spec_dir: string | null;
    locked_test_globs: string[];
    locked_test_files: Record<string, string>;
    drifted_locked_tests: string[];
    drifted_files: string[];
    amend_reason: string | null;
    stale_stages: string[];
  };
  assumptions: unknown;
  tech_stack: unknown;
  reviews: Array<Binding & { required: string[] | null; recorded: string[]; result?: unknown }>;
  verification: Evidence[];
  delivery: Evidence[];
  approvals: Attention[];
  milestones: Milestone[];
  stages: Stage[];
}

export interface Evidence extends Binding {
  stage: string;
  status: string;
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
  scope: ArtifactScope;
  path: string;
  text: string;
  truncated: boolean;
}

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
