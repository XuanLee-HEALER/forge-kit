import type { Attention, ChildTask, Closure, EvidenceSummary, Instance, TaskIdentity } from "../contracts";

export interface Freshness {
  stale: boolean;
  refreshing: boolean;
  refreshed_at: string | null;
}

export interface Issue {
  level: string;
  check: string;
  message: string;
}

export interface Health {
  status: string;
  issue_count: number | null;
  hygiene_count: number | null;
  hooks_trusted: number | null;
  hooks_total: number | null;
  top_issue: Issue | null;
  runs_bytes: number | null;
}

export interface PhaseSummary {
  phase_id: string;
  title: string;
  status: string;
  start_seq: number;
  checkpoint_seq: number | null;
}

export type Nodes = Record<"spec" | "phase" | "review" | "verify" | "ship", string | null>;

export interface TaskCard extends TaskIdentity {
  endpoint: string;
  updated_at: string;
  open_blockers: number | null;
  gap_count: number | null;
  repos: { repo: string; branch: string; head_sha: string | null }[];
  phase_summary: PhaseSummary | null;
  nodes: Nodes | null;
}

export interface WorkspaceTask extends TaskCard {
  parent_task_id: string | null;
  verification_depth: string;
  child_count: number;
  open_child_count: number;
  pending_absorb_count: number;
  evidence_summary: EvidenceSummary | null;
  parent: TaskIdentity | null;
  children: ChildTask[];
}

export interface HomeInstance extends Instance {
  binding: string;
  health: Health;
  active_tasks: TaskCard[] | null;
  archived_count: number | null;
  attention_count: number | null;
  freshness: Freshness;
}

export interface HomeData {
  instances: HomeInstance[];
}

interface Extension {
  status: string;
  value: unknown;
}

export interface WorkspaceData {
  instance: Instance;
  health: Health;
  blueprint: {
    repositories: { repo: string; verification_stage_count: number }[] | null;
    extensions: Record<string, Pick<Extension, "status">> | null;
  } | null;
  attention: Attention[] | null;
  active_tasks: WorkspaceTask[] | null;
  archived_count: number | null;
  freshness: Freshness;
}

export interface BlueprintData {
  repositories:
    | {
        repo: string;
        verification: {
          stages: {
            id: string;
            depends_on: string[];
            when_globs: string[];
            exclude_globs: string[];
            timeout_ms: number;
            flaky_retries: number;
            always: boolean;
          }[];
          profiles: Record<string, unknown>;
          required_profiles: string[];
        };
      }[]
    | null;
  extensions: Record<string, Extension> | null;
  hooks_trust: { checked: boolean; trustedCount: number; totalCount: number };
  issues: Issue[];
  verification_hygiene:
    | { code: string; repo: string; stage?: string; reason: string; suggestion: string }[]
    | null;
  runs: {
    total_bytes: number | null;
    incomplete: boolean;
    heaviest_tasks: { task_id: string; bytes: number; status: string | null }[];
  };
  freshness: Freshness;
}

export interface ArchivedData {
  archived_tasks: (TaskIdentity & {
    parent: TaskIdentity | null;
    endpoint: string;
    updated_at: string;
    closed_at: string | null;
    readiness?: { state: string } | null;
    evidence_summary?: EvidenceSummary | null;
    closure: Closure | null;
    closure_summary?: Closure;
  })[];
  total: number;
  next_cursor: number | null;
  freshness: Freshness;
}
