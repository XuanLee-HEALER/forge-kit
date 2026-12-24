import type { ModelsConfig } from "../../workbench/config";
import { validateSummary, type ReadSummary as Summary } from "../archive-schema/cost-summary";
import { readAuditSummaryValue } from "../archive/files-reader";
import { incompleteTurnWarning } from "../../rollout/refresh-budget";
import { accountingRoles, roles, stages, sumUsage, type Usage } from "../cost-facts/usage";

export type ArchiveRead = { summary: Summary | undefined; damaged: boolean };
export type CostRefresh = (root: string, taskId: string) => Summary | null;

/** Preserve the distinction between an absent archive and a rejected or unreadable archive. */
export function readCostSummary(root: string, taskId: string): ArchiveRead {
  try {
    const value = readAuditSummaryValue(root, taskId);
    return {
      summary: value === undefined ? undefined : validateSummary(value, taskId),
      damaged: false,
    };
  } catch {
    return { summary: undefined, damaged: true };
  }
}

/** Refresh only included partial archives, sharing the caller's cost report budget. */
export function readSelectedCostSummary(
  root: string,
  taskId: string,
  since: number | undefined,
  ledgerDate: number | undefined,
  refresh?: CostRefresh,
): ArchiveRead {
  const observed = readCostSummary(root, taskId);
  const summary = observed.summary;
  if (summary?.archive_status !== "partial" || !summary.warnings.includes(incompleteTurnWarning))
    return observed;
  const created = Number.isFinite(ledgerDate) ? ledgerDate! : Date.parse(summary.created_at);
  if (since !== undefined && (!Number.isFinite(created) || created < since)) return observed;
  const updated = refresh?.(root, taskId);
  return updated ? { summary: updated, damaged: false } : observed;
}

export const legacyExecutorUsage: Usage = {
  input_tokens: 0,
  cached_input_tokens: 0,
  uncached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: 0,
  reasoning_output_tokens: 0,
  total_tokens: 0,
  cache_hit_rate: null,
};

/** Price one archive's model buckets, returning null when billing coverage or rates are unavailable. */
export function estimatedCost(summary: Summary, pricing: ModelsConfig["pricing"]) {
  return summary.billing_usage_incomplete ? null : priceModelUsage(summary.by_model, pricing);
}

/** Price independently measured model buckets using the same rates and completeness rules as cost reports. */
export function priceModelUsage(byModel: Record<string, Usage>, pricing: ModelsConfig["pricing"]) {
  if (!Object.keys(byModel).length) return null;
  let amount = 0;
  for (const [model, usage] of Object.entries(byModel)) {
    const input = usage.uncached_input_tokens;
    const cached = usage.cached_input_tokens;
    const output = usage.output_tokens;
    if (input === null || cached === null || output === null) return null;
    if (input === 0 && cached === 0 && output === 0) continue;
    const price = model && pricing && Object.hasOwn(pricing, model) ? pricing[model] : null;
    if (!price) return null;
    amount +=
      (input / 1e6) * price.input_per_1m +
      (cached / 1e6) * price.cached_input_per_1m +
      (output / 1e6) * price.output_per_1m;
  }
  return Number.isFinite(amount) ? amount : null;
}

/** Price disjoint archive contributions in the same order as their original observations. */
export function combinedEstimate(
  summaries: Summary[],
  disjoint: Summary[],
  pricing: ModelsConfig["pricing"],
  complete: boolean,
) {
  if (!complete || !disjoint.length) return null;
  let total = 0;
  for (const [i, summary] of disjoint.entries()) {
    // A fully deduplicated, measurable archive contributes zero.
    if (
      summary !== summaries[i] &&
      !Object.keys(summary.by_model).length &&
      !summaries[i].billing_usage_incomplete
    )
      continue;
    const price = estimatedCost(summary, pricing);
    if (price === null) return null;
    total += price;
  }
  return Number.isFinite(total) ? total : null;
}

/** Sum the preserved measurements for each role and stage, including the legacy executor default. */
export function attributedBuckets(summaries: Summary[]) {
  const groups = (key: "by_role" | "by_stage", names: readonly string[]) =>
    Object.fromEntries(
      names.map((name) => [
        name,
        sumUsage(
          summaries.flatMap((summary) => {
            const bucket = (summary[key] as Record<string, Usage | undefined>)[name];
            const usage = bucket ?? (key === "by_role" && name === "executor" ? legacyExecutorUsage : null);
            return usage ? [usage] : [];
          }),
          true,
        ),
      ]),
    );
  const roleKeys = summaries.some(({ by_role }) => by_role["review-controller"]) ? accountingRoles : roles;
  return { by_role: groups("by_role", roleKeys), by_stage: groups("by_stage", stages) };
}

/** Aggregate only the model measurements retained by the same deduplication pass as pricing. */
export function modelBuckets(summaries: Summary[]): Record<string, Usage> {
  const groups = new Map<string, Usage[]>();
  for (const summary of summaries) {
    for (const [model, usage] of Object.entries(summary.by_model)) {
      const values = groups.get(model) ?? [];
      values.push(usage);
      groups.set(model, values);
    }
  }
  return Object.fromEntries([...groups].map(([model, values]) => [model, sumUsage(values, true)]));
}
