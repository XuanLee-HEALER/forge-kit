import { redactAuditText } from "../../shared/redact";
import type { Rework, Summary } from "../archive/summary";
import {
  roles,
  rolesBeforeController,
  rolesBeforeExecutor,
  stages,
  sumUsage,
  tokenFields,
  type Usage,
} from "./usage";

const reworkFields = [
  "review_records",
  "review_rounds",
  "review_blocked",
  "review_incomplete",
  "verify_failures",
  "test_failures",
  "lint_failures",
  "build_failures",
  "spec_amendments",
] as const;
const statuses = ["OPEN", "HANDED_OFF", "CLOSED", "CANCELLED"];
const archiveStatuses = ["complete", "partial", "no_rollout"];
const rolesBeforeReviewer = rolesBeforeExecutor.filter((role) => role !== "reviewer");
type ReadEntry = Omit<Summary["usage_entries"][number], "session_id"> & { session_id?: string };
type Session = Summary["sessions"][number];
type ArchiveFields = Pick<Session, "parent_session_id" | "turns" | "encrypted_count" | "usage_by_model">;
type ReadSession = Omit<Session, keyof ArchiveFields> & Partial<ArchiveFields>;
export type ReadSummary = Omit<
  Summary,
  "by_role" | "usage_entries" | "shared_session" | "overlapping_tasks" | "sessions"
> &
  Partial<Pick<Summary, "shared_session" | "overlapping_tasks">> & {
    sessions: ReadSession[];
    usage_entries?: ReadEntry[];
    by_role: Omit<Summary["by_role"], "reviewer" | "executor" | "review-controller"> &
      Partial<Pick<Summary["by_role"], "reviewer" | "executor" | "review-controller">>;
  };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function timestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
function validUsage(value: unknown): value is Usage {
  if (
    !record(value) ||
    !tokenFields.every(
      (field) => Object.hasOwn(value, field) && (value[field] === null || count(value[field])),
    )
  )
    return false;
  const { cache_hit_rate: rate, input_tokens: input, cached_input_tokens: cached } = value;
  return (
    rate === null ||
    (count(input) && input > 0 && count(cached) && cached <= input && rate === cached / input)
  );
}
function validBuckets(buckets: unknown, usage: Usage, keys?: readonly string[]) {
  if (!record(buckets)) return false;
  if (
    keys &&
    (Object.keys(buckets).length !== keys.length || !keys.every((key) => Object.hasOwn(buckets, key)))
  )
    return false;
  const values = Object.values(buckets);
  if (!values.every(validUsage)) return false;
  const sum = sumUsage(values, true);
  return tokenFields.every((field) => sum[field] === usage[field]);
}

function safeString(value: unknown) {
  return typeof value === "string" && redactAuditText(value) === value;
}

/** Accept old session records with absent keys and verify each present v1 extension. */
export function validArchiveSessionFields(value: Record<string, unknown>): boolean {
  const { parent_session_id: parent, turns, encrypted_count: encrypted } = value;
  return (
    (!Object.hasOwn(value, "parent_session_id") ||
      parent === null ||
      (typeof parent === "string" && parent.trim().length > 0 && safeString(parent))) &&
    (!Object.hasOwn(value, "turns") || turns === null || count(turns)) &&
    (!Object.hasOwn(value, "encrypted_count") || count(encrypted)) &&
    (!Object.hasOwn(value, "usage_by_model") ||
      (validUsage(value.usage) &&
        validBuckets(value.usage_by_model, value.usage) &&
        Object.keys(value.usage_by_model as object).every(safeString)))
  );
}

/** Accept the role keys in current archives and preserve each historical key set. */
function summaryRoleKeys(buckets: unknown) {
  if (!record(buckets) || Object.hasOwn(buckets, "review-controller")) return roles;
  if (Object.hasOwn(buckets, "executor")) return rolesBeforeController;
  return Object.hasOwn(buckets, "reviewer") ? rolesBeforeExecutor : rolesBeforeReviewer;
}

/** Validate archived totals and preserve historical role keys for cost reporting. */
export function validateSummary(value: unknown, id: string): ReadSummary {
  const roleKeys = summaryRoleKeys(record(value) ? value.by_role : null);
  if (
    !record(value) ||
    value.schema_version !== 1 ||
    value.task_id !== redactAuditText(id) ||
    !timestamp(value.created_at) ||
    !timestamp(value.captured_at) ||
    !(value.closed_at === null || timestamp(value.closed_at)) ||
    !statuses.some((status) => status === value.status) ||
    !safeString(value.endpoint) ||
    !archiveStatuses.some((status) => status === value.archive_status) ||
    !Array.isArray(value.warnings) ||
    !value.warnings.every(safeString) ||
    ![value.wall_clock_ms, value.active_ms].every((field) => field === null || count(field)) ||
    !Array.isArray(value.usage_missing) ||
    !value.usage_missing.every((field) => tokenFields.includes(field)) ||
    typeof value.billing_usage_incomplete !== "boolean" ||
    !validUsage(value.usage) ||
    !validBuckets(value.by_role, value.usage, roleKeys) ||
    !validBuckets(value.by_stage, value.usage, stages) ||
    !validBuckets(value.by_model, value.usage) ||
    !Object.keys(value.by_model as object).every(safeString) ||
    !record(value.rework) ||
    !reworkFields.every(
      (field) =>
        count((value.rework as Rework)[field]) ||
        (field === "review_rounds" && (value.rework as Rework)[field] === null),
    ) ||
    !Array.isArray(value.sessions) ||
    !value.sessions.every(
      (session) =>
        record(session) &&
        validArchiveSessionFields(session) &&
        safeString(session.session_id) &&
        [session.role, session.model, session.effort].every((field) => field === null || safeString(field)) &&
        [session.started_at, session.ended_at].every((field) => field === null || timestamp(field)) &&
        (session.tool_calls === null || count(session.tool_calls)) &&
        validUsage(session.usage),
    )
  )
    throw new Error("Invalid audit summary");
  let entries: ReadEntry[] | undefined;
  if (value.usage_entries !== undefined) {
    if (!Array.isArray(value.usage_entries)) throw new Error("Invalid audit usage entries");
    const sessions = new Set(value.sessions.map((session) => session.session_id));
    const entryRoles =
      roleKeys === roles || roleKeys === rolesBeforeController ? roleKeys : rolesBeforeExecutor;
    entries = value.usage_entries.map((entry) => {
      if (
        !record(entry) ||
        !(entry.key === null || (typeof entry.key === "string" && /^[a-f0-9]{64}$/.test(entry.key))) ||
        (entry.session_id !== undefined &&
          !(typeof entry.session_id === "string" && sessions.has(entry.session_id))) ||
        !(entry.ts === null || timestamp(entry.ts)) ||
        !entryRoles.some((role) => role === entry.role) ||
        !stages.some((stage) => stage === entry.stage) ||
        !safeString(entry.model) ||
        !validUsage(entry.usage)
      )
        throw new Error("Invalid audit usage entry");
      return {
        key: entry.key,
        ts: entry.ts,
        role: entry.role,
        stage: entry.stage,
        model: entry.model,
        ...(entry.session_id !== undefined && { session_id: entry.session_id }),
        usage: projectUsage(entry.usage),
      } as ReadEntry;
    });
    const total = sumUsage(entries.map((entry) => entry.usage));
    if (tokenFields.some((key) => total[key] !== (value.usage as Usage)[key]))
      throw new Error("Audit usage totals disagree");
  }
  return {
    ...(entries && { usage_entries: entries }),
    ...(typeof value.shared_session === "boolean" && { shared_session: value.shared_session }),
    ...(Array.isArray(value.overlapping_tasks) &&
      value.overlapping_tasks.every(safeString) && { overlapping_tasks: value.overlapping_tasks }),
    schema_version: 1,
    task_id: value.task_id,
    status: value.status,
    endpoint: value.endpoint,
    created_at: value.created_at,
    closed_at: value.closed_at,
    captured_at: value.captured_at,
    wall_clock_ms: value.wall_clock_ms,
    active_ms: value.active_ms,
    archive_status: value.archive_status,
    warnings: value.warnings,
    sessions: value.sessions.map((session) => ({
      session_id: session.session_id,
      ...(Object.hasOwn(session, "parent_session_id") && { parent_session_id: session.parent_session_id }),
      ...(Object.hasOwn(session, "turns") && { turns: session.turns }),
      ...(Object.hasOwn(session, "encrypted_count") && { encrypted_count: session.encrypted_count }),
      ...(session.usage_by_model && { usage_by_model: projectBuckets(session.usage_by_model) }),
      role: session.role,
      model: session.model,
      effort: session.effort,
      started_at: session.started_at,
      ended_at: session.ended_at,
      tool_calls: session.tool_calls,
      usage: projectUsage(session.usage),
    })),
    usage: projectUsage(value.usage),
    usage_missing: value.usage_missing,
    billing_usage_incomplete: value.billing_usage_incomplete,
    by_role: projectBuckets(value.by_role),
    by_stage: projectBuckets(value.by_stage),
    by_model: projectBuckets(value.by_model),
    rework: Object.fromEntries(reworkFields.map((key) => [key, (value.rework as Rework)[key]])),
  } as ReadSummary;
}

function projectUsage(value: Usage) {
  return {
    ...Object.fromEntries(tokenFields.map((key) => [key, value[key]])),
    cache_hit_rate: value.cache_hit_rate,
  } as Usage;
}

function projectBuckets(value: unknown) {
  return Object.fromEntries(
    Object.entries(value as Record<string, Usage>).map(([key, usage]) => [key, projectUsage(usage)]),
  );
}
