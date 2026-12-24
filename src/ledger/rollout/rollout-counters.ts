import { object } from "../../rollout/rollout-record";
import type { Note, RolloutIncrement, RolloutUsage } from "./rollout-usage-types";
import { tokenFields, type TokenField } from "../cost-facts/usage";

/** Initialize every counter as unknown so omissions remain distinguishable from zero. */
function emptyUsage(): RolloutUsage {
  return {
    ...Object.fromEntries(tokenFields.map((key) => [key, null])),
    cache_hit_rate: null,
  } as RolloutUsage;
}

/** Derive implied counters in place, preserving unknown values when the arithmetic cannot prove them. */
function rederive(usage: RolloutUsage): RolloutUsage {
  const total = usage.total_tokens;
  if (
    total !== null &&
    usage.input_tokens === null &&
    usage.output_tokens !== null &&
    total >= usage.output_tokens
  )
    usage.input_tokens = total - usage.output_tokens;
  if (
    total !== null &&
    usage.output_tokens === null &&
    usage.input_tokens !== null &&
    total >= usage.input_tokens
  )
    usage.output_tokens = total - usage.input_tokens;
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = usage;
  usage.uncached_input_tokens = input !== null && cached !== null ? input - cached : null;
  if (
    usage.total_tokens === null &&
    input !== null &&
    output !== null &&
    Number.isSafeInteger(input + output)
  )
    usage.total_tokens = input + output;
  usage.cache_hit_rate = input && cached !== null ? cached / input : null;
  return usage;
}

/** Recognize the original last-token placeholder without interpreting its reported total as usage. */
export function isPlaceholder(raw: unknown) {
  const counters = object(raw);
  const total = counters.total_tokens;
  return (
    counters.input_tokens === 0 &&
    counters.output_tokens === 0 &&
    typeof total === "number" &&
    Number.isSafeInteger(total) &&
    total > 0 &&
    tokenFields.every((key) => key === "total_tokens" || !Object.hasOwn(counters, key) || counters[key] === 0)
  );
}

/** Reject invalid values before deriving missing counters, so a bad field cannot masquerade as omitted. */
export function checkedUsage(raw: unknown, note: Note): RolloutUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const source = object(raw);
  if (!tokenFields.some((key) => Object.hasOwn(source, key))) return null;
  const usage = emptyUsage();
  for (const key of tokenFields) {
    const value = source[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) usage[key] = value;
    else if (value !== undefined && value !== null) {
      note("Invalid token counter");
      return null;
    }
  }
  const uncached = usage.uncached_input_tokens;
  rederive(usage);
  if (
    !consistent(usage) ||
    (uncached !== null && usage.uncached_input_tokens !== null && uncached !== usage.uncached_input_tokens)
  ) {
    note("Inconsistent token counters");
    return null;
  }
  return usage;
}

/** Check relationships among the counters that are present. Unknown components remain permissible. */
function consistent(u: RolloutUsage) {
  const {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: write,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  } = u;
  return (
    (input === null || cached === null || cached <= input) &&
    (input === null || write === null || write <= input) &&
    (output === null || reasoning === null || reasoning <= output) &&
    (total === null || ((input === null || input <= total) && (output === null || output <= total))) &&
    (input === null || output === null || total === null || total === input + output)
  );
}

const ioFields = ["input_tokens", "output_tokens"] as const;
export const coreFields = [...ioFields, "total_tokens"] as const;
const detailFields = ["cached_input_tokens", "cache_write_input_tokens", "reasoning_output_tokens"] as const;

/** Require equal known core counters and no conflicts among shared components. */
export function comparable(a: RolloutUsage | null, b: RolloutUsage | null) {
  return (
    a !== null &&
    b !== null &&
    coreFields.every((key) => a[key] !== null && a[key] === b[key]) &&
    sharedCountersAgree(a, b)
  );
}

/** Compare only counters for which both observations have values. */
export function sharedCountersAgree(a: RolloutUsage, b: RolloutUsage) {
  return tokenFields.every((key) => a[key] === null || b[key] === null || a[key] === b[key]);
}

/** Fill unknown counters from a second observation if their combined totals remain consistent. */
export function withMissing(primary: RolloutUsage, other: RolloutUsage | null) {
  if (!other) return primary;
  const joined = emptyUsage();
  for (const key of tokenFields) joined[key] = primary[key] ?? other[key];
  return consistent(rederive(joined)) ? joined : primary;
}

/** Subtract comparable counters and return null for a decrease or an inconsistent delta. */
export function difference(current: RolloutUsage, previous: RolloutUsage): RolloutUsage | null {
  const diff = emptyUsage();
  for (const key of tokenFields) {
    if (key === "uncached_input_tokens") continue;
    // A zero parent counter proves that its previously omitted subset was zero.
    const zeroInput =
      (key === "cached_input_tokens" || key === "cache_write_input_tokens") && previous.input_tokens === 0;
    const zeroOutput = key === "reasoning_output_tokens" && previous.output_tokens === 0;
    const start = previous[key] ?? (zeroInput || zeroOutput ? 0 : null),
      end = current[key];
    if (start === null || end === null) continue;
    if (end < start) return null;
    diff[key] = end - start;
  }
  return consistent(rederive(diff)) ? diff : null;
}

/** Check whether any reported counter contributes nonzero usage. */
export function positiveUsage(usage: RolloutUsage) {
  return tokenFields.some((field) => (usage[field] ?? 0) > 0);
}

/** Use a cumulative budget to complete separable requests and retain any unattributed remainder. */
export function reconcileSpan(
  budget: RolloutUsage,
  requests: RolloutIncrement[],
  span: RolloutIncrement,
  note: Note,
): RolloutIncrement[] {
  if (!requests.length) return [{ ...span, usage: budget }];
  const assigned = requests.map((request) => ({ ...request, usage: { ...request.usage } }));
  const fieldSum = (key: TokenField) => assigned.reduce((sum, entry) => sum + (entry.usage[key] ?? 0), 0);
  if (coreFields.some((key) => budget[key] !== null && fieldSum(key) > budget[key]!)) {
    note("Cumulative usage conflicts with request records");
    return [{ ...span, usage: budget }];
  }
  const missing = (key: TokenField) => assigned.filter((entry) => entry.usage[key] === null);
  /** Accept an inferred request counter only if its rederived breakdown remains consistent. */
  const fill = (request: RolloutIncrement, key: TokenField, value: number) => {
    const usage = rederive({ ...request.usage, [key]: value });
    if (consistent(usage)) request.usage = usage;
  };
  for (const key of coreFields) {
    if (budget[key] !== null && fieldSum(key) === budget[key])
      for (const request of missing(key)) fill(request, key, 0);
  }
  const covered = ioFields.every(
    (key) => budget[key] !== null && missing(key).length === 0 && fieldSum(key) === budget[key],
  );
  for (const key of detailFields) {
    const limit = budget[key];
    if (limit === null) continue;
    if (fieldSum(key) > limit) {
      note("Cumulative usage conflicts with request token components");
      for (const request of assigned) request.usage[key] = null;
      continue;
    }
    const remaining = limit - fieldSum(key);
    const absent = missing(key);
    if (remaining === 0) {
      for (const request of absent) fill(request, key, 0);
    } else if (covered && absent.length === 1) {
      fill(absent[0], key, remaining);
    }
  }
  for (const request of assigned) rederive(request.usage);
  const remaining = emptyUsage();
  for (const key of tokenFields) {
    const total = budget[key];
    if (total !== null && total > fieldSum(key)) remaining[key] = total - fieldSum(key);
  }
  if (positiveUsage(remaining)) {
    note("Cumulative usage includes unallocated token components");
    assigned.push({ ...span, usage: remaining });
  }
  return assigned;
}
