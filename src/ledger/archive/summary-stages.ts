import { redactAuditText } from "../../shared/redact";
import { time, type Evidence } from "../archive-facts/summary-evidence";
import {
  deliveryStart,
  manualStartEnd,
  reworkWindows,
  type TimedResult,
  type Window,
} from "./summary-stage-results";
import { accountingRoles, stages, type Role, type Stage } from "../cost-facts/usage";

type Session = { session_id: string; role: string | null };
const resets = new Set(["TASK_OPENED", "TASK_REOPENED", "TASK_RESUMED", "SPEC_AMENDED"]);
const endings = new Set(["TASK_CLOSED", "TASK_CANCELLED", "TASK_ABANDONED"]);
const reviewerRoles = new Set<string>(
  accountingRoles.filter(
    (role) => role === "review-controller" || role === "reviewer" || role.startsWith("reviewer-"),
  ),
);

/** In start order, merged windows of the same stage can never overlap each other. */
function concurrent(windows: Window[]) {
  let lastEnd = -Infinity;
  for (const { stage, start, end } of windows) {
    if (stage === "impl" || stage === "unclassified" || start === end) continue;
    if (start < lastEnd) return true;
    lastEnd = end;
  }
  return false;
}

/** Classify each increment once, using role and command evidence to resolve parallel stages. */
export function stageClassifier(
  evidence: Evidence,
  sessions: Session[],
  sessionIntervals: Record<string, [number, number][]>,
  captured: number,
) {
  const windows: Window[] = [];
  const frozenCycles: [number, number][] = [];
  const add = (stage: Stage, start: number, end: number) => {
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end) windows.push({ stage, start, end });
  };
  const eventBounds = evidence.events.filter(
    (event) => resets.has(event.event_type) || endings.has(event.event_type),
  );
  const sessionsById = new Map(sessions.map((session) => [session.session_id, session]));
  let wasFrozen = false;
  const freezes = new Set<number>();
  const historicalFreezes = new Set<number>();
  for (const [index, boundary] of eventBounds.entries()) {
    if (!resets.has(boundary.event_type)) continue;
    const next = eventBounds[index + 1];
    const start = time(boundary.ts);
    const end = next ? time(next.ts) : captured;
    const inCycle = (seq: number) => seq > boundary.seq && (!next || seq < next.seq);
    const cycleEvents = evidence.events.filter((event) => inCycle(event.seq));
    const cycleFreezes = cycleEvents.filter((event) => event.event_type === "SPEC_FROZEN");
    const freeze = cycleFreezes[0];
    const lastFreeze = cycleFreezes.at(-1)?.seq ?? 0;
    if (boundary.event_type === "TASK_OPENED" || boundary.event_type === "SPEC_AMENDED") {
      wasFrozen = false;
      freezes.clear();
    }
    if (boundary.event_type === "TASK_OPENED") historicalFreezes.clear();
    for (const event of cycleFreezes) freezes.add(event.seq);
    if (freeze) add("grill", start, time(freeze.ts));
    const implementationStart = freeze ? time(freeze.ts) : wasFrozen ? start : NaN;
    wasFrozen ||= Boolean(freeze);
    if (wasFrozen) frozenCycles.push([implementationStart, end]);
    const firstWindow = windows.length;
    const results: TimedResult[] = [];
    let implementationEnd = end;
    function downstream(stage: Stage, from: number, to: number, recorded: number) {
      if (Number.isFinite(from) && Number.isFinite(to) && from >= start && to <= recorded && from <= to) {
        implementationEnd = Math.min(implementationEnd, from);
        const endInCycle = Math.min(to, end);
        add(stage, from, endInCycle);
        if (from <= endInCycle) return { start: from, end: endInCycle };
      } else {
        // An unbounded receipt ends the known implementation window. Only a
        // recorded start can place the ambiguity before the receipt itself.
        const ambiguity = Number.isFinite(from) ? Math.max(start, Math.min(from, recorded)) : recorded;
        implementationEnd = Math.min(implementationEnd, ambiguity);
        add("unclassified", ambiguity, Math.min(recorded, end));
      }
    }
    const lastReview = new Map<string, number>();
    for (const review of evidence.reviews.filter((review) => inCycle(review.event.seq))) {
      const { event, meta, session } = review;
      const recorded = time(event.ts);
      const id = session && redactAuditText(session);
      const observed = id ? sessionsById.get(id) : undefined;
      const from = time(meta.started_at);
      const to = time(
        meta.completed_at ?? meta.ended_at ?? meta.finished_at ?? (meta.execution_id ? event.ts : undefined),
      );
      const turns =
        id && observed?.role && reviewerRoles.has(observed.role)
          ? (sessionIntervals[id] ?? []).filter(
              ([begin, finish]) =>
                begin >= Math.max(start, lastReview.get(id) ?? start) && finish <= recorded,
            )
          : [];
      if (id) lastReview.set(id, recorded);
      let interval: Pick<TimedResult, "start" | "end"> | undefined;
      if (!Number.isFinite(from) && turns.length) {
        for (const [begin, finish] of turns) {
          const bound = downstream("review", begin, finish, recorded);
          if (bound) {
            interval = {
              start: Math.min(interval?.start ?? bound.start, bound.start),
              end: Math.max(interval?.end ?? bound.end, bound.end),
            };
          }
        }
      } else interval = downstream("review", from, to, recorded);
      results.push({ ...review, ...interval });
    }
    for (const receipt of evidence.receipts.filter((receipt) => inCycle(receipt.event.seq))) {
      const { event, meta } = receipt;
      const started = time(meta.started_at);
      const finished = time(
        meta.ended_at ??
          meta.finished_at ??
          (typeof meta.duration_ms === "number" ? started + meta.duration_ms : undefined),
      );
      results.push({ ...receipt, ...downstream("verify", started, finished, time(event.ts)) });
    }
    let hasApproval = false;
    for (const approval of evidence.approvalRows) {
      hasApproval ||= [approval.created_at, approval.authorization_at, approval.approved_at].some((value) => {
        const at = time(value);
        return start <= at && at <= end;
      });
      const approved = time(approval.approved_at);
      if (approved < start || approved > end || !Number.isFinite(approved)) continue;
      const settled = time(approval.completed_at ?? approval.revoked_at);
      implementationEnd = Math.min(implementationEnd, approved);
      add("ship", approved, Number.isFinite(settled) ? Math.min(settled, end) : end);
    }
    const handoffs = cycleEvents.filter((event) => event.event_type === "HANDOFF_RECORDED");
    for (const handoff of handoffs) {
      implementationEnd = Math.min(implementationEnd, time(handoff.ts));
      add("ship", time(handoff.ts), end);
    }
    for (const receipt of evidence.manual.filter((receipt) => inCycle(receipt.event.seq))) {
      const recorded = time(receipt.event.ts);
      let previous = -Infinity;
      for (const result of results) {
        if (result.end !== undefined && result.end <= recorded) previous = Math.max(previous, result.end);
      }
      const interval = manualStartEnd(
        receipt.meta,
        recorded,
        start,
        end,
        Number.isFinite(previous) ? previous : implementationStart,
      );
      results.push({ ...receipt, ...(interval && downstream("verify", ...interval, recorded)) });
    }
    if (next?.event_type === "TASK_CLOSED") {
      const from =
        hasApproval || handoffs.length
          ? undefined
          : deliveryStart(
              results,
              next,
              implementationStart,
              freezes,
              lastFreeze,
              evidence.task.endpoint,
              evidence.reviewBindings,
              {
                reviews: evidence.reviews.filter((review) => review.event.seq < boundary.seq),
                freezes: historicalFreezes,
              },
            );
      add("ship", from ?? end, end);
    }
    windows.push(...reworkWindows(windows.slice(firstWindow), results, implementationStart, end, lastFreeze));
    if (implementationStart < implementationEnd) add("impl", implementationStart, implementationEnd);
    for (const event of cycleFreezes) historicalFreezes.add(event.seq);
  }
  const merged: Window[] = [];
  for (const stage of stages) {
    for (const window of windows
      .filter((window) => window.stage === stage)
      .sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last?.stage === stage && last.end >= window.start) last.end = Math.max(last.end, window.end);
      else merged.push(window);
    }
  }
  merged.sort((a, b) => a.start - b.start);
  // A single explicit window still outranks a conflicting role or command.
  return (ts: unknown, fromTs: unknown, role: Role, workflow?: Stage): Stage => {
    const end = time(ts);
    const start = time(fromTs);
    const byRole = reviewerRoles.has(role) ? "review" : role === "implementer" ? "impl" : undefined;
    if (!Number.isFinite(end) || start > end) return "unclassified";
    if (!Number.isFinite(start)) return byRole ?? "unclassified";
    const overlapping = merged.filter((window) =>
      start === end ? window.start <= start && window.end >= end : window.start < end && window.end > start,
    );
    const inferred = byRole ?? workflow;
    const grill = overlapping.find((window) => window.stage === "grill");
    if (grill && start < end) return grill.start <= start && end <= grill.end ? "grill" : "unclassified";
    if (
      inferred &&
      !grill &&
      frozenCycles.some(([from, to]) => from <= start && end <= to) &&
      concurrent(overlapping)
    )
      return inferred;
    if (inferred && overlapping.every((window) => window.stage === "impl" || window.stage === "unclassified"))
      return inferred;
    const stage = overlapping[0]?.stage;
    return stage &&
      overlapping.every((window) => window.stage === stage) &&
      overlapping.some((window) => window.start <= start && window.end >= end)
      ? stage
      : "unclassified";
  };
}
