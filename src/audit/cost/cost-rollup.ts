import type { Database } from "bun:sqlite";
import { summarizeChildren } from "../../ledger/absorb/children";
import { getTaskRepos } from "../../ledger/read-queries";
import type { TaskRecord } from "../../ledger/types";
import { redactAuditText } from "../../shared/redact";
import type { ModelsConfig } from "../../workbench/config";
import {
  type ArchiveRead,
  attributedBuckets,
  combinedEstimate,
  estimatedCost,
  modelBuckets,
  readSelectedCostSummary,
} from "./cost-metrics";
import { disjointMeasurements } from "./cost-overlap";
import type { ReadSummary } from "./cost-summary";
import { createRefreshBudget } from "../archive/refresh";
import type { Rework } from "../archive/summary";
import { sumUsage, tokenFields, type Usage } from "./usage";

type CostTask = Pick<TaskRecord, "task_id" | "title" | "status" | "created_at">;
type CostScope = { parent: CostTask; children: ReturnType<typeof summarizeChildren> };

/** Read the selected task and its direct children inside the caller's database snapshot. */
export function readCostScope(db: Database, root: string, id: string): CostScope | undefined {
  const schema = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  if (schema?.user_version !== 7) return;
  const parent = db
    .query<CostTask & Pick<TaskRecord, "parent_task_id">, [string]>(
      "SELECT task_id, title, status, created_at, parent_task_id FROM tasks WHERE task_id=?",
    )
    .get(id);
  if (!parent) return;
  const ledger = { db, workbenchRoot: root };
  const children = summarizeChildren({ ...ledger, getTaskRepos: (task) => getTaskRepos(ledger, task) }, id);
  if (parent.parent_task_id === null || children.length) return { parent, children };
}

function hasUsage(usage: Usage) {
  return tokenFields.some((field) => usage[field] !== null);
}

function hasBillableUsage(usage: Usage) {
  return (
    usage.uncached_input_tokens !== null && usage.cached_input_tokens !== null && usage.output_tokens !== null
  );
}

/** Only pre-validated, in-window measurements enter the rollup. Ledger identity and disposition are independent. */
function projectRow(
  root: string,
  task: CostTask,
  since: number | undefined,
  pricing: ModelsConfig["pricing"],
  budget: ReturnType<typeof createRefreshBudget>,
  observed?: ArchiveRead,
) {
  const task_id = redactAuditText(task.task_id);
  const identity = { task_id, title: redactAuditText(task.title), status: task.status };
  const noData = { usage: null, estimated_cost_usd: null, rework: null };
  const created = Date.parse(task.created_at);
  const excluded = (warnings: string[] = []) => ({
    row: { ...identity, ...noData, audit_status: "excluded", billing_usage_incomplete: false, warnings },
    summary: undefined,
  });
  if (since !== undefined && created < since) return excluded();
  const { summary, damaged } =
    observed ?? readSelectedCostSummary(root, task.task_id, since, created, budget);
  if (since !== undefined && !Number.isFinite(created)) {
    const fallback = Date.parse(summary?.created_at ?? "");
    if (!Number.isFinite(fallback)) return excluded(["Creation time is unknown."]);
    if (fallback < since) return excluded();
  }
  if (!summary) {
    const live = task.status === "OPEN" || task.status === "HANDED_OFF";
    const audit_status = damaged ? "damaged" : live ? "live" : "missing";
    const warning = damaged
      ? "The audit summary is damaged or unreadable."
      : live
        ? "The active task has no audit summary."
        : "The task has no audit summary.";
    return {
      row: { ...identity, ...noData, audit_status, billing_usage_incomplete: true, warnings: [warning] },
      summary,
    };
  }

  const models = Object.values(summary.by_model);
  const billing_usage_incomplete =
    summary.billing_usage_incomplete ||
    !hasBillableUsage(summary.usage) ||
    !models.length ||
    models.some((usage) => !hasBillableUsage(usage)) ||
    Boolean(summary.usage_entries?.some(({ usage }) => !hasBillableUsage(usage)));
  const estimated_cost_usd = billing_usage_incomplete ? null : estimatedCost(summary, pricing);
  const warnings = new Set(summary.warnings);
  if (summary.archive_status !== "complete") warnings.add("Rollout coverage is incomplete.");
  if (billing_usage_incomplete) warnings.add("Billing usage coverage is incomplete.");
  else if (estimated_cost_usd === null) warnings.add("Model pricing is incomplete for this audit summary.");
  return {
    row: {
      ...identity,
      usage: hasUsage(summary.usage) ? summary.usage : null,
      estimated_cost_usd,
      rework: summary.rework,
      audit_status: summary.archive_status,
      billing_usage_incomplete,
      warnings: [...warnings],
    },
    summary,
  };
}

/** Sum each task's rework once. Unknown fields remain unknown even when other counts are known. */
function totalRework(summaries: ReadSummary[]): Rework | null {
  if (!summaries.length) return null;
  const total = { ...summaries[0].rework };
  for (const { rework } of summaries.slice(1)) {
    for (const key of Object.keys(total) as (keyof Rework)[]) {
      if (key === "review_rounds") {
        total[key] = total[key] === null || rework[key] === null ? null : total[key] + rework[key];
      } else total[key] += rework[key];
    }
  }
  return total;
}

/** Build self rows from archive snapshots and price their disjoint union for the parent total. */
export function taskRollup(
  root: string,
  scope: CostScope,
  since: number | undefined,
  pricing: ModelsConfig["pricing"],
  parentArchive?: ArchiveRead,
  refresh = createRefreshBudget(),
) {
  const selected = projectRow(root, scope.parent, since, pricing, refresh, parentArchive);
  const { warnings: parentWarnings, ...parent } = selected.row;
  const warnings = parentWarnings.map((warning) => redactAuditText(parent.task_id + " — " + warning));
  const observations = selected.summary ? [{ id: scope.parent.task_id, summary: selected.summary }] : [];
  let covered_child_count = 0;
  let billingIncomplete = parent.billing_usage_incomplete;
  const children = scope.children.map(({ task, summary, pendingClose }) => {
    const child = projectRow(root, task, since, pricing, refresh);
    if (child.summary) {
      observations.push({ id: task.task_id, summary: child.summary });
      covered_child_count++;
    }
    billingIncomplete ||= child.row.billing_usage_incomplete;
    return {
      ...child.row,
      absorption_status: {
        absorbed: summary.absorbed.map(redactAuditText),
        discarded: summary.discarded.map(redactAuditText),
        pending: summary.pending.map(redactAuditText),
        pending_close: pendingClose,
      },
    };
  });

  // Use the same ordering as the workspace aggregate when choosing retained increments.
  observations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const summaries = observations.map(({ summary }) => summary);
  const overlap = disjointMeasurements(summaries, warnings);
  const disjoint = overlap.summaries;
  const usage =
    disjoint &&
    sumUsage(
      disjoint.map((summary) => summary.usage),
      true,
    );
  const measured = usage && hasUsage(usage);
  const buckets = measured && disjoint ? attributedBuckets(disjoint) : null;
  const billing_usage_incomplete = billingIncomplete || disjoint === null;
  const estimated_cost_usd = disjoint
    ? combinedEstimate(summaries, disjoint, pricing, !billing_usage_incomplete)
    : null;
  if (estimated_cost_usd === null && summaries.length && !billing_usage_incomplete)
    warnings.push("Model pricing is incomplete for the rollup.");
  return {
    parent,
    children,
    total: {
      usage: measured ? usage : null,
      estimated_cost_usd,
      by_role: overlap.roleConflict ? null : (buckets?.by_role ?? null),
      by_stage: overlap.stageConflict ? null : (buckets?.by_stage ?? null),
      by_model: measured && disjoint ? modelBuckets(disjoint) : null,
      rework: totalRework(summaries),
      child_count: children.length,
      covered_child_count,
      billing_usage_incomplete,
    },
    warnings,
  };
}
