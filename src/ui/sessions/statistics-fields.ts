import { object } from "../../rollout/rollout-record";
import { redactUiText } from "../../instance-registry/response-redaction";

export type SessionUsage = {
  uncached_input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cache_hit_rate: number | null;
};
export type SessionStatus = "running" | "completed" | "aborted" | "archived" | "unknown";

export type SessionNode = {
  session_id: string;
  parent_session_id: string | null;
  role: string | null;
  model: string | null;
  effort: string | null;
  status: SessionStatus;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  turns: number | null;
  tool_calls: number | null;
  encrypted_count: number | null;
  usage: SessionUsage;
  estimated_cost_usd: number | null;
  subtree?: { usage: SessionUsage; estimated_cost_usd: number | null };
  transcript_available: boolean | null;
};

export type SessionStats = Omit<SessionNode, "session_id" | "parent_session_id" | "role" | "subtree">;
/** Fixed numeric projection; archive and live data both pass through the same integer gate. */
export function safeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The cache hit fraction is derived once from validated input components. */
export function sessionUsage(value: unknown): SessionUsage {
  const usage = object(value);
  const uncached_input_tokens = safeCount(usage.uncached_input_tokens);
  const cached_input_tokens = safeCount(usage.cached_input_tokens);
  const input =
    safeCount(usage.input_tokens) ??
    (uncached_input_tokens !== null && cached_input_tokens !== null
      ? safeCount(uncached_input_tokens + cached_input_tokens)
      : null);
  const ratio = input && cached_input_tokens !== null ? cached_input_tokens / input : null;
  return {
    uncached_input_tokens,
    cached_input_tokens,
    output_tokens: safeCount(usage.output_tokens),
    total_tokens: safeCount(usage.total_tokens),
    cache_hit_rate: ratio !== null && ratio >= 0 && ratio <= 1 ? ratio : null,
  };
}

/** Redact the complete string before enforcing the displayed field budget. */
export function displayField(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const bytes = Buffer.from(redactUiText(value));
  let end = Math.min(bytes.length, 8192);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** Display undefined or unreliable fields as unknown. */
export function unknownStats(transcript_available: boolean | null): SessionStats {
  return {
    model: null,
    effort: null,
    status: "unknown",
    started_at: null,
    ended_at: null,
    duration_ms: null,
    turns: null,
    tool_calls: null,
    encrypted_count: null,
    usage: sessionUsage(null),
    estimated_cost_usd: null,
    transcript_available,
  };
}
