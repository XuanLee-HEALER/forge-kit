import { bindingRoles, type ReviewBinding } from "../spec/review-floors";
import type { ReviewRole } from "../../workbench/config";
import { decodeGateSnapshot, type GateSnapshotAttachment } from "../readiness/gate-snapshot";
import { normalizeReviewRole, type EventRecord } from "../base/types";
import type { Stage } from "../cost-facts/usage";
import { time, type StageResult } from "../archive-facts/summary-evidence";

export type Window = { stage: Stage; start: number; end: number };
export type TimedResult = StageResult & { start?: number; end?: number };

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

/** Fill unused time after failures and after passes that lead into a later actual window or refreeze. */
export function reworkWindows(
  windows: Window[],
  results: TimedResult[],
  frozen: number,
  end: number,
  lastFreeze: number,
) {
  if (!Number.isFinite(frozen)) return [];
  const occupied = windows.toSorted((a, b) => a.start - b.start);
  const rework: Window[] = [];
  for (const result of results) {
    if (!result.status || result.end === undefined || result.end < frozen) continue;
    let start = result.end;
    let limit = end;
    if (result.status === "pass") {
      let followingStart = Infinity;
      for (const next of results) {
        if (next !== result && next.status && next.start !== undefined && next.start >= result.end)
          followingStart = Math.min(followingStart, next.start);
      }
      if (followingStart === Infinity && lastFreeze <= result.event.seq) continue;
      limit = Math.min(limit, followingStart);
    }
    for (const window of occupied) {
      if (window.start === result.end && window.end === result.end) continue;
      if (window.start >= start) {
        limit = Math.min(limit, window.start);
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

function reviewFreeze(result: TimedResult, freezes: ReadonlySet<number>) {
  const seq = result.meta.freeze_seq;
  if (!Object.hasOwn(result.meta, "freeze_seq")) return undefined;
  return typeof seq === "number" && freezes.has(seq) && seq < result.event.seq ? seq : NaN;
}

function issuedReviewFloor(
  result: TimedResult,
  freeze: number,
  bindings: ReadonlyMap<number, ReviewBinding>,
) {
  const binding = bindings.get(freeze);
  if (!binding || result.event.seq >= binding.until) return undefined;
  const role = normalizeReviewRole(typeof result.meta.role === "string" ? result.meta.role : undefined);
  const floor = bindingRoles(binding, result.event.repo)?.[role as ReviewRole] ?? binding.floor;
  return result.event.seq >= floor && result.meta.review_floor_seq === floor ? floor : undefined;
}

/** Resolve only explicitly referenced issues with matching scope and proved range. */
function repairsReview(
  pass: TimedResult,
  issue: TimedResult,
  attachments: GateSnapshotAttachment[],
  freezes: ReadonlySet<number>,
  bindings?: ReadonlyMap<number, ReviewBinding>,
  retainedAtFreeze?: number,
) {
  const passFreeze = reviewFreeze(pass, freezes);
  const issueFreeze = reviewFreeze(issue, freezes);
  const role = (result: TimedResult) =>
    normalizeReviewRole(typeof result.meta.role === "string" ? result.meta.role : undefined);
  if (
    issue.event.repo !== pass.event.repo ||
    issue.event.branch !== pass.event.branch ||
    role(issue) !== role(pass) ||
    issue.meta.review_task_id !== pass.meta.review_task_id ||
    Number.isNaN(passFreeze) ||
    Number.isNaN(issueFreeze) ||
    (passFreeze === undefined || issueFreeze === undefined
      ? passFreeze !== issueFreeze
      : passFreeze < issueFreeze) ||
    issue.meta.review_floor_seq !== pass.meta.review_floor_seq
  )
    return false;

  if (bindings && passFreeze !== undefined && issueFreeze !== undefined) {
    for (const [result, freeze] of [
      [pass, passFreeze],
      [issue, issueFreeze],
    ] as const) {
      if (issuedReviewFloor(result, freeze, bindings) === undefined) return false;
    }
  }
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
      row.freeze_seq === (retainedAtFreeze ?? pass.meta.freeze_seq),
  )?.stages.review;
  if (gate?.state === "fail") return false;

  // Equality establishes a full repeat or a repair immediately after a blocked prefix.
  if (passBase === issueBase && passHead === issueHead) return true;
  if (passBase === issueHead) return issue.meta.report_status === "blocked" && passHead !== issueBase;

  // The recorded gate checked Git ancestry and resolved issues on this attachment's
  // current floor, including retained receipts from an earlier freeze.
  return passFreeze !== undefined && gate?.state === "pass";
}

/** Keep issues and dispositions on an unchanged repository/role floor across amendment cycles. */
function retainedReviews(
  history: { reviews: TimedResult[]; freezes: ReadonlySet<number> },
  currentFreeze: number,
  bindings: ReadonlyMap<number, ReviewBinding>,
) {
  const binding = bindings.get(currentFreeze);
  if (!binding?.roles) return [];
  return history.reviews.filter((review) => {
    const freeze = reviewFreeze(review, history.freezes);
    if (freeze === undefined || Number.isNaN(freeze)) return false;
    const role = normalizeReviewRole(typeof review.meta.role === "string" ? review.meta.role : undefined);
    const currentFloor = bindingRoles(binding, review.event.repo)?.[role as ReviewRole];
    return currentFloor !== undefined && issuedReviewFloor(review, freeze, bindings) === currentFloor;
  });
}

/** Infer delivery from actual cycle timing while resolving reviews on their unchanged historical floors. */
export function deliveryStart(
  results: TimedResult[],
  closed: EventRecord,
  frozen: number,
  freezes: ReadonlySet<number>,
  lastFreeze: number,
  endpoint: string,
  bindings?: ReadonlyMap<number, ReviewBinding>,
  history?: { reviews: TimedResult[]; freezes: ReadonlySet<number> },
) {
  if (!Number.isFinite(frozen)) return undefined;
  const { snapshot, status, force_incomplete, force_reason } = decodeGateSnapshot(
    closed.payload_json,
    closed.ts,
  );
  if (
    force_incomplete ||
    force_reason ||
    (endpoint === "local" &&
      (status === "unavailable" ||
        (snapshot && (snapshot.endpoint !== endpoint || snapshot.readiness.state !== "pass"))))
  )
    return undefined;
  const attachments = snapshot?.attachments ?? [];
  const waivers = new Set(
    attachments.flatMap((row) => row.review_waivers.map(({ review_seq }) => review_seq)),
  );
  const unresolvedReviews = new Map<number, TimedResult>();
  const unresolvedVerifications = new Set<string>();
  let passed = false;
  let latest = -Infinity;
  const currentFreeze = Math.max(...freezes);
  const prior = history && bindings ? retainedReviews(history, currentFreeze, bindings) : [];
  const priorSet = new Set(prior);
  const historicalFreezes = new Set([...freezes, ...(history?.freezes ?? [])]);
  for (const result of [...prior, ...results].sort((a, b) => a.event.seq - b.event.seq)) {
    const historical = priorSet.has(result);
    if (
      (!historical && time(result.event.ts) < frozen) ||
      result.meta.reused === true ||
      result.meta.reused_from
    )
      continue;
    const ended = !historical && result.end !== undefined && result.end >= frozen ? result.end : undefined;
    if (ended !== undefined) latest = Math.max(latest, ended);
    if (!result.status) continue;
    if (
      result.status === "pass" &&
      ended !== undefined &&
      result.event.seq > lastFreeze &&
      (result.kind !== "review" || !Number.isNaN(reviewFreeze(result, freezes)))
    )
      passed = true;

    if (result.kind === "review") {
      if (result.status === "fail") unresolvedReviews.set(result.event.seq, result);
      else {
        for (const [, reference] of result.summary?.matchAll(/(?:\bseq\s+|#)([1-9]\d*)\b/gi) ?? []) {
          const seq = Number(reference);
          const issue = unresolvedReviews.get(seq);
          if (
            issue &&
            !Number.isNaN(reviewFreeze(result, historical ? historicalFreezes : freezes)) &&
            repairsReview(
              result,
              issue,
              attachments,
              historicalFreezes,
              bindings,
              historical ? currentFreeze : undefined,
            )
          )
            unresolvedReviews.delete(seq);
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
