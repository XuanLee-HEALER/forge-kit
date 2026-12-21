import { auditRefreshCandidateLimit, auditRefreshTimeMs } from "../../audit/archive/refresh-budget";
import { costWindow, readCostReport } from "../../audit/cost/cost-report";
import { refreshUiAudits } from "../audit-refresh";
import { tokenFields } from "../../audit/cost/usage";
import { invalidRequest } from "./http-error";
import { requireOnlineRoot } from "../projections/ledger-reader";
import { redactUiText, redactUiValue } from "../response-redaction";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function counter(value: unknown): value is number {
  return nonnegative(value) && Number.isSafeInteger(value);
}

function rate(value: unknown): value is number {
  return nonnegative(value) && value <= 1;
}

function restoreMetrics(
  raw: unknown,
  safe: unknown,
  fields: readonly string[],
  valid: (value: unknown) => boolean,
) {
  if (!record(raw) || !record(safe)) return;
  for (const field of fields)
    if (Object.hasOwn(raw, field)) safe[field] = valid(raw[field]) ? raw[field] : null;
}

function restoreUsage(raw: unknown, safe: unknown) {
  restoreMetrics(raw, safe, tokenFields, counter);
  restoreMetrics(raw, safe, ["cache_hit_rate"], rate);
}

/** Restore trusted usage under public bucket labels, preserving whole-bucket redaction. */
function restoreBuckets(raw: unknown, safe: unknown) {
  if (!record(raw) || !record(safe)) return;
  const labels = new Map<string, unknown>();
  for (const [key, usage] of Object.entries(raw)) {
    const label = redactUiText(key);
    labels.set(label, labels.has(label) ? null : usage);
  }
  for (const [label, usage] of labels) {
    if (!Object.hasOwn(safe, label) || !record(safe[label])) continue;
    if (usage === null) safe[label] = null;
    else restoreUsage(usage, safe[label]);
  }
}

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

/** Only restore fixed numeric slots, never identities, warnings or user-supplied bucket keys. */
function restoreRollupRow(raw: unknown, safe: unknown) {
  if (!record(raw) || !record(safe)) return;
  restoreUsage(raw.usage, safe.usage);
  restoreMetrics(raw, safe, ["estimated_cost_usd"], nonnegative);
  restoreMetrics(raw.rework, safe.rework, reworkFields, counter);
}

function restoreRollup(raw: unknown, safe: unknown) {
  if (!record(raw) || !record(safe)) return;
  restoreRollupRow(raw.parent, safe.parent);
  if (Array.isArray(raw.children) && Array.isArray(safe.children)) {
    for (const [index, child] of raw.children.entries()) restoreRollupRow(child, safe.children[index]);
  }
  const total = raw.total;
  const output = safe.total;
  if (!record(total) || !record(output)) return;
  restoreRollupRow(total, output);
  restoreMetrics(total, output, ["child_count", "covered_child_count"], counter);
  for (const name of ["by_role", "by_stage", "by_model"]) restoreBuckets(total[name], output[name]);
}

/** Redact all labels and text, then restore only verified metrics from fixed report positions. */
export function redactReport(raw: Record<string, unknown>): Record<string, unknown> {
  const safe = redactUiValue(raw) as Record<string, unknown>;
  restoreRollup(raw.rollup, safe.rollup);
  restoreUsage(raw.usage, safe.usage);
  restoreMetrics(raw.average_usage, safe.average_usage, tokenFields, nonnegative);
  restoreMetrics(raw.average_usage_denominators, safe.average_usage_denominators, tokenFields, counter);
  restoreMetrics(raw, safe, ["estimated_cost"], nonnegative);
  for (const name of ["by_role", "by_stage", "by_model"]) restoreBuckets(raw[name], safe[name]);
  for (const name of ["role_shares", "stage_shares"])
    if (record(raw[name])) restoreMetrics(raw[name], safe[name], Object.keys(raw[name]), rate);
  for (const list of ["sessions", "usage_entries"]) {
    const rawEntries = raw[list];
    const safeEntries = safe[list];
    if (!Array.isArray(rawEntries) || !Array.isArray(safeEntries)) continue;
    for (const [index, entry] of rawEntries.entries()) {
      const safeEntry = safeEntries[index];
      if (record(entry) && record(safeEntry)) restoreUsage(entry.usage, safeEntry.usage);
    }
  }
  return safe;
}

/** Collect the report's eligible archives, then reread only when the worker publishes an update. */
function costReport(
  root: string,
  task: string | undefined,
  since: number | undefined,
  options: Parameters<typeof readCostReport>[3],
) {
  const candidates = new Set<string>();
  const deadline = Date.now() + auditRefreshTimeMs;
  const observed = readCostReport(root, task, since, options, (_, id) => {
    if (candidates.size < auditRefreshCandidateLimit && Date.now() < deadline) candidates.add(id);
    return null;
  });
  return refreshUiAudits(root, [...candidates], deadline)
    ? readCostReport(root, task, since, options)
    : observed;
}

/** Project the shared CLI report using the instance UI's default date window and D1 model totals. */
export function instanceCost(root: string, selected: string | null) {
  const window = selected === "all" ? null : uiCostWindow(selected ?? "30");
  requireOnlineRoot(root);
  const report = costReport(root, undefined, window?.since, { includeModelBuckets: true });
  return { ...redactReport(report), days: window?.days ?? "all" };
}

/** Project cost without raw usage entries for a task whose membership the route has checked. */
export function taskCost(root: string, taskId: string) {
  const full: Record<string, unknown> = costReport(root, taskId, undefined, { includeTaskRollup: true });
  const { usage_entries: _usageEntries, estimated_cost_usd: _usd, ...report } = full;
  return redactReport(report);
}

function uiCostWindow(days: string) {
  try {
    return costWindow(days);
  } catch {
    throw invalidRequest("Use all or a positive day count within the supported date range.");
  }
}
