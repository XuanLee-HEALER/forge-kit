export const tokenFields = [
  "input_tokens",
  "cached_input_tokens",
  "uncached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
] as const;

export type TokenField = (typeof tokenFields)[number];
export type Usage = Record<TokenField, number | null> & { cache_hit_rate: number | null };
export const roles = [
  "main",
  "implementer",
  "reviewer",
  "reviewer-business",
  "reviewer-quality",
  "reviewer-simplify",
  "reviewer-comments",
  "analyst",
  "scanner",
  "executor",
  "other",
] as const;
/** Current session roles. Standard cost reports retain the existing role keys when no controller contributed. */
export const accountingRoles = [...roles, "review-controller"] as const;
export const rolesBeforeExecutor = roles.filter((role) => role !== "executor");
export type Role = (typeof accountingRoles)[number];
export const stages = ["grill", "impl", "review", "verify", "ship", "unclassified"] as const;
export type Stage = (typeof stages)[number];

export function sumUsage(items: Usage[], aggregated = false): Usage {
  const usage = Object.fromEntries(tokenFields.map((field) => [field, null])) as Usage;
  let cachePairMissing = false;
  for (const item of items) {
    for (const field of tokenFields) {
      if (item[field] !== null) usage[field] = (usage[field] ?? 0) + item[field];
    }
    const input = item.input_tokens;
    const cached = item.cached_input_tokens;
    cachePairMissing ||=
      (input === null) !== (cached === null) || Boolean(aggregated && input && item.cache_hit_rate === null);
  }
  usage.cache_hit_rate =
    !cachePairMissing && usage.input_tokens && usage.cached_input_tokens !== null
      ? usage.cached_input_tokens / usage.input_tokens
      : null;
  return usage;
}

export function usageBuckets<Key extends string>(
  keys: readonly Key[],
  items: Usage[],
  keyFor: (index: number) => Key,
) {
  const groups = new Map<Key, Usage[]>(keys.map((key) => [key, []]));
  for (const [index, usage] of items.entries()) groups.get(keyFor(index))!.push(usage);
  return Object.fromEntries([...groups].map(([key, values]) => [key, sumUsage(values)])) as Record<
    Key,
    Usage
  >;
}

/** Keep deduplicated usage associated with its actual model, including unknown-model measurements. */
export function usageByModel(entries: { model: string | null; usage: Usage }[]) {
  const groups = new Map<string, Usage[]>();
  for (const { model, usage } of entries) {
    const key = model ?? "";
    const items = groups.get(key) ?? [];
    items.push(usage);
    groups.set(key, items);
  }
  return Object.fromEntries([...groups].map(([model, items]) => [model, sumUsage(items)]));
}
