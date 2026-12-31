import type { MarkdownNode } from "../../../src/ui/markdown/nodes";

export type Topic = "ledger.milestone" | "approval.changed" | "instance.health" | "session.activity";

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
