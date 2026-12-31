import { sha256Hex } from "../../shared/hash";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { PrScope } from "../../git/pr-scope";

export function normalizeReviewRole(role?: string | null): string {
  const raw = (role ?? "").trim().toLowerCase();
  if (!raw) return "default";
  if (raw.startsWith("review-")) return raw.slice("review-".length);
  return raw;
}

// Older executors stored preflight selections as failed reviews. Project their original
// receipts at read time so the immutable event chain and genuine v0.4 reviews survive.
export function reviewFactKind(evidence: {
  kind?: string;
  meta?: { report_status?: unknown; backend?: unknown; attempts?: unknown; coverage?: { reused?: number } };
}) {
  if (evidence.kind === "review_selection") return "review_selection";
  if (evidence.kind !== "review") return undefined;
  const meta = evidence.meta;
  if (
    meta?.report_status === "incomplete" &&
    meta.backend === null &&
    !meta.coverage?.reused &&
    Array.isArray(meta.attempts) &&
    meta.attempts.length === 0
  )
    return "review_selection";
  return "review";
}

export type EvidenceSource = "tool" | "hook" | "manual" | "subagent";

export function evidenceSource(payload: { source?: unknown; kind?: string }, actor: string): EvidenceSource {
  const source = Object.hasOwn(payload, "source") ? payload.source : actor;
  if (payload.source === "subagent" && payload.kind === "review") return "subagent";
  return source === "hook" || source === "tool" ? source : "manual";
}

export const EXECUTABLE_EVIDENCE = new Set(["lint", "test", "build", "hurl", "review", "pr"]);

export type TaskStatus = "OPEN" | "HANDED_OFF" | "CLOSED" | "CANCELLED" | "ABANDONED";

export type DeliveryEndpoint = string;

export type VerificationDepth = "targeted" | "full";

export type SpecAmendScope = "requirement" | "invariant" | "tech_spec" | "test_spec" | "addendum";
export type ReviewFloors = Record<import("../../workbench/config").ReviewRole, number>;

import type { LockedGitlinks } from "../../git/pinned-tree";
export type { LockedTreeEntry, LockedGitlinks } from "../../git/pinned-tree";

export interface TechStackCheck {
  repo: string;
  id: string;
  status: "USE" | "N/A" | "DEVIATE";
  reason: string;
  decision_seq: number | null;
}

export interface SpecFrozenPayload {
  specs_only?: boolean;
  review_floor_seq?: ReviewFloors;
  addendum_bytes?: number;
  assumptions?:
    | { status: "NONE"; description?: string }
    | {
        status: "CONFIRMED";
        description: string;
        topic?: string;
      }[];
  tech_stack_checks?: TechStackCheck[];
  tech_stack_scope_outside_sha256?: string;
  spec_dir: string;
  files: Record<string, string>;
  hashes: Record<string, string>;
  locked_test_coverage?: LockedTestCoverage[];
  locked_test_globs: string[];
  locked_test_modes: Record<string, string>;
  locked_test_blobs: Record<string, string>;
  locked_gitlinks: LockedGitlinks;
  locked_test_revisions: Record<string, string[]>;
  tracked_locked_tests: Record<string, string>;
  locked_test_files: Record<string, string>;
}

export interface SpecAmendedPayload {
  scope: SpecAmendScope;
  reason: string;
  stale_stages: string[];
  repos?: string[];
  review_repo_aliases?: { attach_seq: number; repo: string }[];
  spec_dir?: string;
}

export interface SpecConfirmedPayload {
  spec_dir: string;
  doc_key: "ssot";
  doc_path: string;
  doc_sha256: string;
}

export type SpecConfirmedEvent = EventRecord & {
  event_type: "SPEC_CONFIRMED";
  actor: "human";
  session_id: string;
};

export interface TaskSpecState {
  task_id: string;
  state: "NONE" | "FROZEN" | "AMENDED";
  ssot_confirmed: boolean;
  ssot_confirmed_seq: number | null;
  ssot_confirmed_sha256: string | null;
  freeze_seq: number | null;
  amend_seq: number | null;
  spec_dir: string | null;
  files: Record<string, string> | null;
  hashes: Record<string, string> | null;
  locked_test_globs: string[];
  locked_test_files: Record<string, string>;
  amend_scope: SpecAmendScope | null;
  amend_scopes: SpecAmendScope[];
  amend_reason: string | null;
  stale_stages: string[];
  drifted_files: string[];
  drifted_locked_tests: string[];
  drift_detected: boolean;
  review_floor_seq: ReviewFloors;
  evidence_floor_seq: { lint: number; test: number; review: number; fat: number };
}

/** Hash UTF-8 text to a lowercase SHA-256 digest using the ledger’s existing string API. */
export function sha256String(input: string): string {
  return sha256Hex(input);
}

export const ENDPOINT_RANK: Record<DeliveryEndpoint, number> = {
  investigation: 0,
  local: 1,
  fat: 2,
  pr: 3,
  prod: 4,
};

export interface TaskRecord {
  task_id: string;
  parent_task_id: string | null;
  title: string;
  status: TaskStatus;
  endpoint: DeliveryEndpoint;
  verification_depth: VerificationDepth;
  open_blockers: number;
  last_verified_sha: string | null;
  tip_hash: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface TaskRepoRecord {
  repo: string;
  branch: string;
  worktree: string | null;
  task_id: string;
  base_sha: string | null;
  head_sha: string | null;
  attached_at: string;
}

export interface TaskBlockerRecord {
  task_id: string;
  blocker_id: string;
  status: "OPEN" | "CLOSED";
  summary: string;
  opened_at: string;
  closed_at: string | null;
}

export interface EventRecord {
  id: number;
  task_id: string;
  seq: number;
  ts: string;
  event_type: string;
  actor: string;
  session_id: string | null;
  tool_use_id: string | null;
  repo: string | null;
  branch: string | null;
  sha: string | null;
  payload_json: string;
  prev_hash: string;
  entry_hash: string;
}

export interface ExemptionRecord {
  id: number;
  repo: string;
  branch: string;
  head_sha: string | null;
  reason: string;
  created_at: string;
  expires_at: string | null;
}

export type RunbookStatus = "PENDING" | "APPROVED" | "COMPLETED" | "REVOKED";

export interface RunbookTagAction {
  remote?: string;
  repo: string;
  tag: string;
  sha: string;
  task_id?: string;
}

export interface RunbookAfterMergeTagAction {
  repo: string;
  tag: string;
  remote: "origin";
  resource: string;
  origin_hash: string;
  base_oid: string;
  prs: {
    number: number;
    task_id: string;
    branch: string;
    head: string;
    scope: PrScope;
  }[];
}

export interface RunbookPrAction {
  repo: string;
  number: number;
  task_id?: string;
  pin?: { url: string; head: string; branch: string; base: string; base_oid?: string; merged_oid?: string };
}

export interface RunbookSqlFileAction {
  host: string;
  path: string;
  sha256: string;
}

export interface PinnedCommand {
  cwd: string;
  argv: string[];
  files?: Record<string, string>;
}
export type StageAction = {
  kind: "stage";
  stage: string;
  target: string;
  execute: PinnedCommand;
  observe: PinnedCommand;
};

export interface ReleaseObserver {
  task_id: string;
  repo: string;
  branch: string;
  endpoint: string;
  action_id: string;
  versions: { repo: string; head: string }[];
  stage: StageAction;
}

export interface OrdinaryRunbookScope {
  endpoint: string;
  depth: string;
  repos: Array<{ repo: string; branch: string; head: string; origin_hash: string | null }>;
}

export interface RunbookActions {
  ordinary_scope?: OrdinaryRunbookScope;
  release_observers?: ReleaseObserver[];
  task_ids?: string[];
  after_merge_tags?: RunbookAfterMergeTagAction[];
  tags: RunbookTagAction[];
  prs: RunbookPrAction[];
  sql_files: RunbookSqlFileAction[];
  kubectl_commands: string[];
}

export interface RunbookRecord {
  runbook_id: string;
  task_id: string | null;
  task_ids: string[];
  title: string;
  status: RunbookStatus;
  actions_json: string;
  actions_hash: string;
  created_at: string;
  approved_at: string | null;
  approved_session_id: string | null;
  expires_at: string | null;
  completed_at: string | null;
  revoked_at: string | null;
}

export const VALID_ENDPOINTS = new Set<string>(["investigation", "local", "pr", "prod"]);

export const VALID_DEPTHS = new Set<string>(["targeted", "full"]);

export function nowIso(): string {
  return new Date().toISOString();
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Hash the ordered JSON array of event fields, including the prior hash and exact payload JSON text.
 * Normalize absent optional fields to null to preserve the ledger chain format.
 */
export function computeEntryHash(fields: {
  prev_hash: string;
  task_id: string;
  seq: number;
  ts: string;
  event_type: string;
  actor: string;
  session_id: string | null;
  tool_use_id: string | null;
  repo: string | null;
  branch: string | null;
  sha: string | null;
  payload_json: string;
}): string {
  const preimage = JSON.stringify([
    fields.prev_hash,
    fields.task_id,
    fields.seq,
    fields.ts,
    fields.event_type,
    fields.actor,
    fields.session_id ?? null,
    fields.tool_use_id ?? null,
    fields.repo ?? null,
    fields.branch ?? null,
    fields.sha ?? null,
    fields.payload_json,
  ]);
  return sha256Hex(preimage);
}

export function ledgerDbPath(workbenchRoot: string): string {
  return join(workbenchRoot, ".workbench", "ledger", "ledger.sqlite");
}

/** Task query methods shared by the CLI ledger and read-only consumers. */
export interface TaskReadAccess {
  readonly db: Database;
  readonly workbenchRoot: string;
  getTaskRepos(task_id: string): TaskRepoRecord[];
  getTask(task_id: string): TaskRecord | null;
  getTaskEvents(task_id: string): EventRecord[];
  getSpecState(task_id: string): TaskSpecState;
  listOpenTasks(): TaskRecord[];
}

export interface LedgerReader extends TaskReadAccess {
  getRunbook(runbook_id: string): RunbookRecord | null;
}

/** Existing ledgers keep the rules under which their opening event was recorded. */
export function usesV05(ledger: Pick<LedgerReader, "db">, taskId: string): boolean {
  const row = ledger.db
    .query<{ version: string | null }, [string]>(
      "SELECT json_extract(payload_json, '$.workflow_version') AS version FROM events WHERE task_id=? AND event_type='TASK_OPENED' ORDER BY seq LIMIT 1",
    )
    .get(taskId);
  return row?.version === "0.5";
}

export function isRolloutEndpoint(endpoint: string): boolean {
  return endpoint === "prod" || !VALID_ENDPOINTS.has(endpoint);
}

export type LockedTestCoverage = {
  repo: string;
  branch: string;
  checkout_sha256: string;
  skipped_paths_sha256: string[];
};
