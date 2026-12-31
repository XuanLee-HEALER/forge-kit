import { redactUiValue } from "../../instance-registry/response-redaction";
import type { listSessions } from "../sessions/sessions";
import { UiError } from "./http-error";
export const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
};

export function json(value: unknown, status = 200): Response {
  return jsonResponse(redactUiValue(value), status);
}

export function jsonResponse(value: unknown, status: number): Response {
  const headers: Record<string, string> = { ...securityHeaders, "Cache-Control": "no-store" };
  if (status === 405) headers.Allow = "GET";
  return Response.json(value, { status, headers });
}

/** Restore only validated numeric counters after the uniform response redaction. */
export function sessionsResponse(value: ReturnType<typeof listSessions>): Response {
  const safe = redactUiValue(value) as typeof value;
  const counter = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const usageCounters = (usage: (typeof value.sessions)[number]["usage"]) => {
    const rate = usage.cache_hit_rate;
    return {
      uncached_input_tokens: counter(usage.uncached_input_tokens),
      cached_input_tokens: counter(usage.cached_input_tokens),
      output_tokens: counter(usage.output_tokens),
      total_tokens: counter(usage.total_tokens),
      cache_hit_rate:
        typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : null,
    };
  };
  for (const [index, session] of safe.sessions.entries()) {
    const observed = value.sessions[index];
    session.usage = usageCounters(observed.usage);
    if (session.subtree && observed.subtree) session.subtree.usage = usageCounters(observed.subtree.usage);
  }
  return jsonResponse(safe, 200);
}

export function errorResponse(error: unknown): Response {
  const failure =
    error instanceof UiError
      ? error
      : new UiError(503, "ledger_unavailable", "The requested resource is unavailable. Retry shortly.", true);
  const response = json(
    {
      error: {
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable,
      },
    },
    failure.status,
  );
  if (failure.scope) response.headers.set("X-Forge-Error-Scope", failure.scope);
  return response;
}
