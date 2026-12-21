import { decodeGateSnapshot, type GateSnapshotAttachment } from "../../ledger/readiness/gate-snapshot";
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
  return JSON.stringify([...scope, meta.mode, meta.environment, meta.stage, meta.command]);
}

/** A reported fix needs the same review scope and a compatible range, confirmed at close for nonexact ancestry. */
function repairsReview(pass: TimedResult, issue: TimedResult, attachments: GateSnapshotAttachment[]) {
  const role = (result: TimedResult) =>
    normalizeReviewRole(typeof result.meta.role === "string" ? result.meta.role : undefined);
  if (
    issue.event.repo !== pass.event.repo ||
    issue.event.branch !== pass.event.branch ||
    role(issue) !== role(pass) ||
    issue.meta.review_task_id !== pass.meta.review_task_id ||
    issue.meta.freeze_seq !== pass.meta.freeze_seq ||
    issue.meta.review_floor_seq !== pass.meta.review_floor_seq
  )
    return false;

  const passBase = pass.meta.base ?? pass.meta.base_sha;
  const passHead = pass.meta.head ?? pass.meta.head_sha ?? pass.event.sha;
  const issueBase = issue.meta.base ?? issue.meta.base_sha;
  const issueHead = issue.meta.head ?? issue.meta.head_sha ?? issue.event.sha;
  if (
    typeof passBase !== "string" ||
    !passBase ||
    typeof passHead !== "string" ||
    !passHead ||
    typeof issueBase !== "string" ||
    !issueBase ||
    typeof issueHead !== "string" ||
    !issueHead ||
    passBase === passHead ||
    issueBase === issueHead
  )
    return false;

  const gate = attachments.find(
    (row) =>
      row.repo === pass.event.repo &&
      row.branch === pass.event.branch &&
      row.freeze_seq === pass.meta.freeze_seq,
  )?.stages.review;
  if (gate?.state === "fail") return false;

  // Equality establishes a full repeat or a repair immediately after a blocked prefix.
  if (passBase === issueBase && passHead === issueHead) return true;
  if (passBase === issueHead) return issue.meta.report_status === "blocked" && passHead !== issueBase;

  // The recorded gate checked Git ancestry and resolved issues for this attachment and freeze.
  return gate?.state === "pass";
}

/** Find an eligible close-only delivery window from same-cycle results and exact recorded review waivers. */
export function deliveryStart(results: TimedResult[], closed: EventRecord, frozen: number) {
  if (!Number.isFinite(frozen)) return undefined;
  const attachments = decodeGateSnapshot(closed.payload_json, closed.ts).snapshot?.attachments ?? [];
  const waivers = new Set(
    attachments.flatMap((row) => row.review_waivers.map(({ review_seq }) => review_seq)),
  );
  const unresolvedReviews = new Map<number, TimedResult>();
  const unresolvedVerifications = new Set<string>();
  let passed = false;
  let latest = -Infinity;
  for (const result of results.toSorted((a, b) => a.event.seq - b.event.seq)) {
    if (time(result.event.ts) < frozen || result.meta.reused === true || result.meta.reused_from) continue;
    const ended = result.end !== undefined && result.end >= frozen ? result.end : undefined;
    if (ended !== undefined) latest = Math.max(latest, ended);
    if (!result.status) continue;
    if (result.status === "pass" && ended !== undefined) passed = true;

    if (result.kind === "review") {
      if (result.status === "fail") unresolvedReviews.set(result.event.seq, result);
      else {
        for (const [, reference] of result.summary?.matchAll(/(?:\bseq\s+|#)([1-9]\d*)\b/gi) ?? []) {
          const seq = Number(reference);
          const issue = unresolvedReviews.get(seq);
          if (issue && repairsReview(result, issue, attachments)) unresolvedReviews.delete(seq);
        }
      }
    } else {
      const scope = resultScope(result);
      if (result.status === "fail") unresolvedVerifications.add(scope);
      else if (ended !== undefined) unresolvedVerifications.delete(scope);
    }
  }
  if (
    passed &&
    !unresolvedVerifications.size &&
    [...unresolvedReviews.keys()].every((seq) => waivers.has(seq))
  ) {
    return latest;
  }
}
