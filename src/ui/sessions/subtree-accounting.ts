import { sessionUsage, type SessionNode, type SessionUsage } from "./statistics";

const usageFields = [
  "uncached_input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "total_tokens",
] as const;

/** Sum a complete metric, keeping unknown observations visible in subtree totals. */
function addMetric(left: number | null, right: number | null) {
  return left === null || right === null ? null : left + right;
}

/** Aggregate each authorized session once, in leaf-to-root order, preserving per-session measurements. */
export function addSubtreeAccounting(nodes: SessionNode[]) {
  const byId = new Map(nodes.map((node) => [node.session_id, node]));
  const pending = new Map<string, number>();
  for (const { parent_session_id: parent } of byId.values()) {
    if (parent && byId.has(parent)) pending.set(parent, (pending.get(parent) ?? 0) + 1);
  }
  const ready = [...byId.values()].filter(({ session_id }) => !pending.has(session_id));
  const totals = new Map<string, { usage: SessionUsage; estimated_cost_usd: number | null }>();
  for (const node of ready) {
    const data = totals.get(node.session_id) ?? {
      usage: node.usage,
      estimated_cost_usd: node.estimated_cost_usd,
    };
    if (totals.has(node.session_id)) node.subtree = { ...data, usage: sessionUsage(data.usage) };
    const parent = node.parent_session_id && byId.get(node.parent_session_id);
    if (!parent) continue;
    const total = totals.get(parent.session_id) ?? {
      usage: { ...parent.usage },
      estimated_cost_usd: parent.estimated_cost_usd,
    };
    for (const key of usageFields) total.usage[key] = addMetric(total.usage[key], data.usage[key]);
    total.estimated_cost_usd = addMetric(total.estimated_cost_usd, data.estimated_cost_usd);
    totals.set(parent.session_id, total);
    const remaining = pending.get(parent.session_id)! - 1;
    pending.set(parent.session_id, remaining);
    if (remaining === 0) ready.push(parent);
  }
}
