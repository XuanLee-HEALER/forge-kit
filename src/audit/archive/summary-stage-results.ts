import { decodeGateSnapshot } from "../../ledger/readiness/gate-snapshot";
import { normalizeReviewRole, type EventRecord } from "../../ledger/types";
import type { Stage } from "../cost/usage";
import { time, type StageResult } from "./summary-evidence";

export type Window = { stage: Stage; start: number; end: number };
export type TimedResult = StageResult & { end?: number };

const finishFields = ["completed_at", "ended_at", "finished_at"] as const;

/** Use explicit manual timing when present. A damaged interval never falls back to estimation. */
export function manualStartEnd(
  meta: StageResult["meta"],
  recorded: number,
  cycleStart: number,
  cycleEnd: number,
  previousEnd: number,
): [number, number] | undefined {
  const hasTiming = ["started_at", ...finishFields, "duration_ms"].some((field) =>
    Object.hasOwn(meta, field),
  );
  const field = finishFields.find((key) => Object.hasOwn(meta, key));
  const start = hasTiming ? time(meta.started_at) : previousEnd;
  const end = !hasTiming
    ? recorded
    : field
      ? time(meta[field])
      : typeof meta.duration_ms === "number"
        ? start + meta.duration_ms
        : NaN;
  if (
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= cycleStart &&
    start <= end &&
    end <= Math.min(cycleEnd, recorded)
  )
    return [start, end];
}

/** Fill only unused post-failure time before the next downstream window. */
export function reworkWindows(windows: Window[], results: TimedResult[], frozen: number, end: number) {
  if (!Number.isFinite(frozen)) return [];
  const occupied = windows.toSorted((a, b) => a.start - b.start);
  const rework: Window[] = [];
  for (const result of results) {
    if (result.status !== "fail" || result.end === undefined || result.end < frozen) continue;
    let start = result.end;
    let limit = end;
    for (const window of occupied) {
      if (window.start === result.end && window.end === result.end) continue;
      if (window.start >= start) {
        limit = window.start;
        break;
      }
      start = Math.max(start, window.end);
    }
    if (start < limit) rework.push({ stage: "impl", start, end: limit });
  }
  return rework;
}

function resultScope({ event, kind, meta }: StageResult) {
  const scope = [kind, event.repo, event.branch];
  if (kind === "manual") return JSON.stringify([...scope, event.sha]);
  if (kind === "review") {
    const role = normalizeReviewRole(typeof meta.role === "string" ? meta.role : undefined);
    return JSON.stringify([...scope, role, meta.base ?? meta.base_sha]);
  }
  return JSON.stringify([...scope, meta.mode, meta.environment, meta.stage, meta.command]);
}

/** Find an eligible close-only delivery window from same-cycle results and exact recorded review waivers. */
export function deliveryStart(results: TimedResult[], closed: EventRecord, frozen: number) {
  if (!Number.isFinite(frozen)) return undefined;
  const waivers = new Set(
    decodeGateSnapshot(closed.payload_json, closed.ts).snapshot?.attachments.flatMap((row) =>
      row.review_waivers.map(({ review_seq }) => review_seq),
    ),
  );
  const unresolved = new Map<string, TimedResult>();
  let passed = false;
  let latest = -Infinity;
  for (const result of results.toSorted((a, b) => a.event.seq - b.event.seq)) {
    if (time(result.event.ts) < frozen || result.meta.reused === true || result.meta.reused_from) continue;
    const ended = result.end !== undefined && result.end >= frozen ? result.end : undefined;
    if (ended !== undefined) latest = Math.max(latest, ended);
    if (!result.status) continue;
    const scope = resultScope(result);
    if (result.status === "fail") unresolved.set(scope, result);
    else if (ended !== undefined) {
      passed = true;
      unresolved.delete(scope);
    }
  }
  if (
    passed &&
    [...unresolved.values()].every(({ kind, event }) => kind === "review" && waivers.has(event.seq))
  ) {
    return latest;
  }
}
