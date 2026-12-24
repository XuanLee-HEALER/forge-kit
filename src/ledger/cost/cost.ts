import { refreshAudit } from "../archive/refresh";
import { auditRefreshLargeBytes, createRefreshBudget } from "../../rollout/refresh-budget";
import { costWindow, readCostReport } from "./cost-report";
import { tokenFields, type Usage } from "../cost-facts/usage";

/** Build a CLI cost report with one shared in-process archive refresh budget. */
export function costReport(
  root: string,
  task: string | undefined,
  since: number | undefined,
  options?: Parameters<typeof readCostReport>[3],
) {
  const budget = createRefreshBudget({ deadline: Date.now() + 10_000, bytes: auditRefreshLargeBytes });
  return readCostReport(root, task, since, options, (root, id) => refreshAudit(root, id, budget));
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

/** Print the selected archive report. Invalid window syntax propagates as a CLI usage error. */
export function costCli(root: string, task: string | undefined, values: { days?: string; json?: boolean }) {
  const since = values.days === undefined ? undefined : costWindow(values.days).since;
  const report = costReport(root, task, since);
  if (values.json) console.log(JSON.stringify(report));
  else printCost(report);
}
