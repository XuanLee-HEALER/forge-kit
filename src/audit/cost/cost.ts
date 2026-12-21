import type { Database } from "bun:sqlite";
import { loadModelsConfig, type ModelsConfig } from "../../workbench/config";
import { redactAuditText } from "../../shared/redact";
import { disjointMeasurements } from "./cost-overlap";
import {
  attributedBuckets,
  combinedEstimate,
  legacyExecutorUsage,
  modelBuckets,
  readSelectedCostSummary,
  type ArchiveRead,
} from "./cost-metrics";
import { taskRollup, readCostScope } from "./cost-rollup";
import type { ReadSummary as Summary } from "./cost-summary";
import { createRefreshBudget } from "../archive/refresh";
import { listAuditTasks, readAuditDatabase } from "../archive/files-reader";
import type { Rework } from "../archive/summary";
import { sumUsage, tokenFields, type Usage } from "./usage";

/** Capture dates and any selected relationship rows from one read-only ledger snapshot. */
function taskSelection(root: string, task: string | undefined, withRollup: boolean, warnings: string[]) {
  const dates = new Map<string, number>();
  let scope: ReturnType<typeof readCostScope>;
  let db: Database | null = null;
  try {
    db = readAuditDatabase(root);
    const connection = db;
    connection?.transaction(() => {
      type TaskDate = { task_id: string; created_at: string };
      const tasks =
        task === undefined
          ? connection.query<TaskDate, []>("SELECT task_id, created_at FROM tasks").all()
          : connection
              .query<TaskDate, [string]>("SELECT task_id, created_at FROM tasks WHERE task_id=?")
              .all(task);
      for (const row of tasks) dates.set(row.task_id, Date.parse(row.created_at));
      if (withRollup && task !== undefined) {
        try {
          scope = readCostScope(connection, root, task);
        } catch {
          warnings.push("Ledger child cost coverage is unavailable.");
        }
      }
    })();
  } catch {
    warnings.push("Ledger task coverage is unavailable.");
  } finally {
    db?.close();
  }
  return { dates, scope };
}

function reworkScore(rework: Rework) {
  return (
    rework.review_blocked +
    rework.review_incomplete +
    rework.verify_failures +
    rework.test_failures +
    rework.lint_failures +
    rework.build_failures +
    rework.spec_amendments
  );
}

function aggregate(summaries: Summary[], observations = summaries) {
  const values = summaries.map((summary) => summary.usage);
  const usage = sumUsage(values, true);
  const average_usage_denominators = Object.fromEntries(
    tokenFields.map((field) => [
      field,
      observations.filter((summary) => summary.usage[field] !== null).length,
    ]),
  );
  const average_usage = Object.fromEntries(
    tokenFields.map((field) => [
      field,
      usage[field] === null ? null : usage[field] / average_usage_denominators[field],
    ]),
  );
  const { by_role, by_stage } = attributedBuckets(summaries);
  const shares = (buckets: Record<string, Usage>) =>
    Object.fromEntries(
      Object.entries(buckets).map(([key, value]) => [
        key,
        usage.total_tokens && !(key === "reviewer" && value.total_tokens === null)
          ? (value.total_tokens ?? 0) / usage.total_tokens
          : null,
      ]),
    );
  const rework_top = summaries
    .map(({ task_id, rework }) => ({ task_id, rework, score: reworkScore(rework) }))
    .sort((a, b) => b.score - a.score || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  return {
    usage,
    average_usage,
    average_usage_denominators,
    by_role,
    by_stage,
    role_shares: shares(by_role),
    stage_shares: shares(by_stage),
    rework_top,
  };
}

/** Report archived cost. A single parent also shows direct-child totals unless the caller requests self only. */
export function costReport(
  root: string,
  task: string | undefined,
  since: number | undefined,
  options?: { includeModelBuckets?: boolean; includeTaskRollup?: boolean },
) {
  const warnings: string[] = [];
  const { dates, scope } = taskSelection(root, task, options?.includeTaskRollup !== false, warnings);
  let listed: string[] = [];
  try {
    if (task === undefined) listed = listAuditTasks(root);
  } catch {
    warnings.push("The audit directory could not be listed.");
  }
  const ids = task === undefined ? [...new Set([...dates.keys(), ...listed])].sort() : [task];
  const summaries: Summary[] = [];
  let ownArchive: ArchiveRead | undefined;
  const refresh = createRefreshBudget();
  const coverage = {
    matched_tasks: 0,
    readable_summaries: 0,
    missing_summaries: 0,
    damaged_summaries: 0,
    partial_summaries: 0,
    unknown_creation_time: 0,
    no_rollout_summaries: 0,
  };
  for (const id of ids) {
    const date = dates.get(id);
    if (since !== undefined && date !== undefined && date < since) continue;
    const archive = readSelectedCostSummary(root, id, since, date, refresh);
    if (scope) ownArchive = archive;
    const { summary, damaged } = archive;
    if (since !== undefined) {
      const created =
        date !== undefined && Number.isFinite(date) ? date : Date.parse(summary?.created_at ?? "");
      if (created < since) continue;
      if (!Number.isFinite(created)) {
        coverage.unknown_creation_time++;
        continue;
      }
    }
    coverage.matched_tasks++;
    if (damaged) coverage.damaged_summaries++;
    else if (!summary) coverage.missing_summaries++;
    else {
      summaries.push(summary);
      coverage.readable_summaries++;
      if (summary.archive_status === "partial") coverage.partial_summaries++;
      if (summary.archive_status === "no_rollout") coverage.no_rollout_summaries++;
    }
  }
  if (!summaries.length) warnings.push("No audit summary is available for the selection.");
  if (coverage.missing_summaries) warnings.push("Some matching tasks have no audit summary.");
  if (coverage.damaged_summaries)
    warnings.push("Some matching tasks have a damaged or unreadable audit summary.");
  if (coverage.unknown_creation_time)
    warnings.push("Some tasks were excluded because their creation time is unknown.");
  if (coverage.partial_summaries || coverage.no_rollout_summaries)
    warnings.push("Rollout coverage is incomplete.");
  let pricing: ModelsConfig["pricing"];
  try {
    pricing = loadModelsConfig(root).pricing;
  } catch {
    warnings.push("The model pricing configuration could not be read.");
  }
  const overlap = task === undefined ? disjointMeasurements(summaries, warnings) : undefined;
  const disjoint = overlap ? overlap.summaries : summaries;
  const estimated_cost = disjoint
    ? combinedEstimate(
        summaries,
        disjoint,
        pricing,
        disjoint.length === coverage.matched_tasks && !coverage.unknown_creation_time,
      )
    : null;
  if (estimated_cost === null && summaries.length)
    warnings.push("A complete estimate is unavailable because pricing or usage coverage is incomplete.");
  const since_at = since === undefined ? null : new Date(since).toISOString();
  if (task !== undefined) {
    const summary = summaries[0];
    return {
      ...summary,
      ...(summary && {
        sessions: summary.sessions.map(
          ({ session_id, role, model, effort, started_at, ended_at, tool_calls, usage }) => ({
            session_id,
            role,
            model,
            effort,
            started_at,
            ended_at,
            tool_calls,
            usage,
          }),
        ),
        by_role: { ...summary.by_role, executor: summary.by_role.executor ?? legacyExecutorUsage },
      }),
      task_id: redactAuditText(task),
      since_at,
      coverage,
      estimated_cost,
      estimated_cost_usd: estimated_cost,
      warnings: [...new Set([...(summary?.warnings ?? []), ...warnings])],
      ...(scope && { rollup: taskRollup(root, scope, since, pricing, ownArchive, refresh) }),
    };
  }
  const totals = aggregate(disjoint ?? [], summaries);
  return {
    ...totals,
    ...(options?.includeModelBuckets && {
      by_model: disjoint ? modelBuckets(disjoint) : null,
    }),
    ...(!disjoint && { usage: null, average_usage: null, rework_top: aggregate(summaries).rework_top }),
    ...(!disjoint || overlap?.roleConflict ? { by_role: null, role_shares: null } : {}),
    ...(!disjoint || overlap?.stageConflict ? { by_stage: null, stage_shares: null } : {}),
    since_at,
    coverage,
    estimated_cost,
    warnings,
  };
}

function printCost(report: ReturnType<typeof costReport>) {
  const cell = (value: string | number | null | undefined) => String(value ?? "—").replace(/[\t\r\n]/g, " ");
  const row = (...values: (string | number | null | undefined)[]) => console.log(values.map(cell).join("\t"));
  const percent = (rate: number | null) => (rate === null ? null : (rate * 100).toFixed(2) + "%");
  const single = "task_id" in report;
  row(single ? "Task " + report.task_id : "Task cost totals");
  if (report.since_at !== null) row("created_since", report.since_at);
  row("estimated_cost", report.estimated_cost);
  row("Coverage", ...Object.keys(report.coverage));
  row("Tasks", ...Object.values(report.coverage));
  if (report.usage && report.coverage.readable_summaries) {
    const columns = [...tokenFields, "cache_hit_rate"];
    const counts = (usage: Usage) => [
      ...tokenFields.map((field) => usage[field]),
      percent(usage.cache_hit_rate),
    ];
    row("");
    row("Token usage", ...columns);
    row("Total", ...counts(report.usage));
    if (!single && "average_usage" in report && report.average_usage && report.average_usage_denominators) {
      const mean = report.average_usage;
      const denominators = report.average_usage_denominators;
      row("Average per task", ...tokenFields.map((field) => mean[field]));
      row("Average denominators", ...tokenFields.map((field) => denominators[field]));
    }
    row("");
    const showBuckets = (
      label: string,
      buckets: Record<string, Usage> | null,
      shares?: Record<string, number | null> | null,
    ) => {
      if (!buckets) {
        row(label, null);
        return;
      }
      row(label, ...columns, ...(shares ? ["total_share"] : []));
      for (const [key, usage] of Object.entries(buckets))
        row(key, ...counts(usage), ...(shares ? [percent(shares[key])] : []));
    };
    showBuckets("Role", report.by_role, "role_shares" in report ? report.role_shares : undefined);
    row("");
    showBuckets("Stage", report.by_stage, "stage_shares" in report ? report.stage_shares : undefined);
    if (single && report.rework) {
      row("");
      row("Rework", ...Object.keys(report.rework));
      row("Count", ...Object.values(report.rework));
    }
    if (!single && "rework_top" in report && report.rework_top?.length) {
      row("");
      row("Rework rank", "Task", "Score");
      for (const [index, { task_id, score }] of report.rework_top.entries()) row(index + 1, task_id, score);
    }
  }
  if (report.warnings.length) {
    row("");
    for (const warning of report.warnings) row("Warning", warning);
  }
  if ("rollup" in report && report.rollup) {
    const { parent, children, total, warnings } = report.rollup;
    row("");
    row("Cost breakdown", "Task", "Title", "Status", "Audit", "Tokens", "USD");
    for (const [index, task] of [parent, ...children].entries())
      row(
        index === 0 ? "Self" : "Child",
        task.task_id,
        task.title,
        task.status,
        task.audit_status,
        task.usage?.total_tokens,
        task.estimated_cost_usd,
      );
    row("Rollup Total Cost", total.estimated_cost_usd, "USD");
    row("Rollup token usage", total.usage?.total_tokens);
    row("Child audit coverage", total.covered_child_count, "of", total.child_count);
    row("Billing usage", total.billing_usage_incomplete ? "incomplete" : "complete for selected tasks");
    for (const warning of warnings) row("Warning", warning);
    for (const child of children)
      for (const warning of child.warnings) row("Warning", child.task_id, warning);
  }
}

/** Validate CLI day syntax and compute its cutoff from one captured clock reading. */
export function costWindow(rawDays: string, now = Date.now()) {
  const days = Number(rawDays);
  const since = now - days * 86400000;
  if (!/^\d+$/.test(rawDays) || !Number.isSafeInteger(days) || days <= 0 || since < -8640000000000000)
    throw new Error("--days must be a positive integer within the supported date range");
  return { days, since };
}

/** Print the selected archive report. Invalid window syntax propagates as a CLI usage error. */
export function costCli(root: string, task: string | undefined, values: { days?: string; json?: boolean }) {
  const since = values.days === undefined ? undefined : costWindow(values.days).since;
  const report = costReport(root, task, since);
  if (values.json) console.log(JSON.stringify(report));
  else printCost(report);
}
