import { validTaskId } from "./artifacts";
import { forbidden, invalidRequest, UiError } from "./http-error";
/** Require an allowlisted authority and a matching HTTP Origin before checking the method. */
export function verifyRequest(request: Request, port: number): void {
  const host = request.headers.get("host")?.toLowerCase();
  const authority = /^(127\.0\.0\.1|localhost|forge\.localhost)(?::([1-9][0-9]*))?$/.exec(host ?? "");
  const origin = request.headers.get("origin")?.toLowerCase();
  if (!authority || Number(authority[2] ?? "80") !== port) throw forbidden();
  const expected = "http://" + authority[1] + (port === 80 ? "" : ":" + port);
  if (origin !== undefined && origin !== expected) throw forbidden();
  if (request.method !== "GET") throw new UiError(405, "method_not_allowed", "Only GET is allowed.");
}

export function decodePart(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw invalidRequest("The request contains invalid URL encoding.");
  }
}

export function instanceId(raw: string, decoded = false): string {
  const id = decoded ? raw : decodePart(raw);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw invalidRequest("The instance ID is invalid.");
  return id;
}

export function taskId(raw: string, decoded = false): string {
  const id = decoded ? raw : decodePart(raw);
  if (!validTaskId(id)) throw invalidRequest("The task ID is invalid.");
  return id;
}

/** Accept only parameters declared by the route, with one value for each and valid URL encoding. */
export function query(url: URL, allowed: string[]): URLSearchParams {
  const params = new URLSearchParams();
  if (!url.search) return params;
  for (const field of url.search.slice(1).split("&")) {
    const split = field.indexOf("=");
    const name = decodePart((split < 0 ? field : field.slice(0, split)).replaceAll("+", " "));
    const value = split < 0 ? "" : decodePart(field.slice(split + 1).replaceAll("+", " "));
    if (!allowed.includes(name) || params.has(name)) throw invalidRequest();
    params.set(name, value);
  }
  return params;
}

export function eventQuery(url: URL) {
  const params = query(url, ["cursor", "limit", "q", "type"]);
  const positive = (value: string, max: number) => {
    const parsed = Number(value);
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > max)
      throw invalidRequest("Use a valid positive cursor or page size.");
    return parsed;
  };
  const rawCursor = params.get("cursor");
  const rawLimit = params.get("limit");
  const q = params.get("q");
  const type = params.get("type");
  if (q?.includes("\0") || type?.includes("\0")) throw invalidRequest();
  return {
    cursor: rawCursor === null ? null : positive(rawCursor, Number.MAX_SAFE_INTEGER),
    limit: rawLimit === null ? 50 : positive(rawLimit, 100),
    q: q?.trim() ? q : null,
    type: type || null,
  };
}

/** Normalize the bounded archive page before deriving a cache key. */
export function archivedQuery(url: URL) {
  const params = query(url, ["limit", "cursor", "q", "status"]);
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const raw = params.get(key);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max)
      throw invalidRequest();
    return value;
  };
  const q =
    params
      .get("q")
      ?.trim()
      .replace(/[A-Z]/g, (letter) => letter.toLowerCase()) || undefined;
  const status = params.get("status");
  if (q?.includes("\0") || (status !== null && !["CLOSED", "CANCELLED", "ABANDONED"].includes(status)))
    throw invalidRequest();
  return {
    limit: integer("limit", 20, 1, 100),
    cursor: integer("cursor", 0, 0, Number.MAX_SAFE_INTEGER),
    q,
    status: status ?? undefined,
  };
}

/** Validate the fixed legacy resource query before dispatching to the worker. */
export function legacyQuery(url: URL, resource: string, taskScoped: boolean): void {
  if (resource === "events") {
    eventQuery(url);
    return;
  }
  const allowed =
    resource === "artifact" || resource === "artifact-media"
      ? ["scope", "path"]
      : resource === "changes" || resource === "diff"
        ? ["repo", "mode", "commit", ...(resource === "diff" ? ["path"] : [])]
        : resource === "transcript"
          ? ["view", "cursor", "limit", "q", "kind"]
          : resource === "cost" && !taskScoped
            ? ["days"]
            : [];
  const params = query(url, allowed);
  if (
    (resource === "artifact" || resource === "artifact-media") &&
    (!params.get("scope") || !params.get("path"))
  )
    throw invalidRequest();
}
