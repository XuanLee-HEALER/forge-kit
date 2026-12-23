import type { RolloutPrefixObserver } from "./rollout-prefixes";
import { redactAuditText } from "../../shared/redact";
import { string, timestamp, turnId, type RolloutRecord } from "./rollout-record";
import { rolloutUsage } from "./rollout-usage";
import type { RolloutIncrement, RolloutUsage } from "./rollout-usage-types";
import { createTrace, type TraceEntry } from "../archive/trace";
import { roles as auditRoles, sumUsage, usageByModel, type Usage } from "../cost/usage";
import type { Evidence } from "../archive/summary-evidence";

import {
  indexRollouts,
  mergedRecords,
  prepareRolloutReads,
  type RolloutInventory,
  type Note,
  type RolloutInputs,
  type SessionFile,
} from "./rollout-files";
import { archivedParents, sessionTree } from "./rollout-tree";

export { readMirrorIdentities } from "./rollout-mirrors";

export type RolloutSession = {
  session_id: string;
  parent_session_id: string | null;
  turns: number | null;
  encrypted_count: number;
  role: string;
  model: string | null;
  effort: string | null;
  started_at: string | null;
  ended_at: string | null;
  tool_calls: number;
  usage: RolloutUsage;
  usage_by_model?: Record<string, Usage>;
};

const knownRoles = new Set<string>(auditRoles);

/** Normalize known role spellings, including the historical bare reviewer subroles. */
function roleBucket(raw: string | null) {
  if (!raw) return null;
  const value = raw.toLowerCase().trim();
  if (knownRoles.has(value)) return value;
  if (knownRoles.has("reviewer-" + value)) return "reviewer-" + value;
  return null;
}

/** Use the current terminal event to bound observation, even when handoff leaves closed_at empty. */
export function auditObservationEnd(evidence: Evidence, captured: number): number {
  const { events, task } = evidence;
  if (task.closed_at) return Date.parse(task.closed_at);
  const handoff =
    task.status === "HANDED_OFF" && events.findLast((event) => event.event_type === "HANDOFF_RECORDED");
  return handoff ? Date.parse(handoff.ts) : captured;
}

/** Pair true turn records that intersect the task window, including completions after its end. */
export function sessionTime(
  records: RolloutRecord[],
  note: Note,
  startAt: number,
  endAt: number,
  captured = Date.now(),
) {
  let started_at: string | null = null;
  let ended_at: string | null = null;
  const starts = new Map<string, string>();
  const completed = new Set<string>();
  const intervals: [number, number][] = [];
  let complete = true;
  for (const { type, ts, payload } of records) {
    if (ts) {
      if (!started_at || ts < started_at) started_at = ts;
      if (!ended_at || ts > ended_at) ended_at = ts;
    }
    if (type === "rollout_gap") complete = false;
    if (type !== "event_msg") continue;
    const kind = string(payload.type) ?? "";
    const explicitId = turnId(payload);
    const id = explicitId ?? "implicit";
    const start = timestamp(payload.started_at);
    if (kind === "task_started" || kind === "turn_started") {
      const from = start ?? ts;
      // A start in the future has a suspect clock and cannot safely be ruled out as unrelated.
      if (from && Date.parse(from) > endAt && Date.parse(from) <= captured) continue;
      if (starts.has(id) || completed.has(id) || !from) complete = false;
      if (from) starts.set(id, from);
    } else if (["task_complete", "task_completed", "turn_completed", "turn_aborted"].includes(kind)) {
      const paired = starts.get(id);
      const from = start ?? paired;
      const to = timestamp(payload.completed_at) ?? ts;
      if (!paired && ((from && Date.parse(from) > endAt) || (!from && to && Date.parse(to) > endAt)))
        continue;
      starts.delete(id);
      if (to && Date.parse(to) < startAt && (!from || Date.parse(from) < startAt)) continue;
      if (from && Date.parse(from) > endAt) continue;
      if (from && to && from <= to) intervals.push([Date.parse(from), Date.parse(to)]);
      else {
        complete = false;
        note("Turn boundary is missing or inconsistent");
      }
      if ((start && paired && start !== paired) || completed.has(id)) complete = false;
      if (explicitId) completed.add(explicitId);
    }
  }
  const bounded = !starts.size && intervals.length > 0;
  if (!bounded) note("Turn boundaries are incomplete");
  if (!started_at || !ended_at) note("Session timestamps are missing");
  return { started_at, ended_at, intervals, complete: complete && bounded };
}

/** Infer a stage from one kind of workflow call wholly within a measured request's paired turn. */
function workflowStage(
  increment: RolloutIncrement,
  turns: [number, number][],
  commands: ReturnType<typeof createTrace>["workflow_commands"],
) {
  const { ts, from_ts, cumulative } = increment;
  if (!commands.length || cumulative || !ts || !from_ts) return;
  const start = Date.parse(from_ts);
  const end = Date.parse(ts);
  if (start > end || !turns.some(([first, last]) => first <= start && last >= end)) return;
  let stage: RolloutIncrement["workflow_stage"];
  for (const command of commands) {
    if (command.ts < from_ts || command.ts > ts) continue;
    if (stage && command.stage !== stage) return;
    stage = command.stage;
  }
  return stage;
}

export type RolloutRefresh = {
  inventory: RolloutInventory;
  warnings: string[];
  select(files: SessionFile[]): boolean;
};

/** Attribute captured records and usage to task anchors within their time window. Trace inclusion is optional. */
export function readRollouts(
  evidence: Evidence,
  captured: number,
  includeTrace: boolean,
  inputs?: RolloutInputs,
  prefixes?: RolloutPrefixObserver,
  refresh?: RolloutRefresh,
) {
  const { anchors, lifecycleSessions, roles, task } = evidence;
  const start = Date.parse(task.created_at),
    end = auditObservationEnd(evidence, captured);
  const inWindow = (ts: string | null) => ts !== null && Date.parse(ts) >= start && Date.parse(ts) <= end;
  const overlapping = new Set<string>();
  let shared = false;
  const warnings = new Set(refresh?.warnings);
  const sessions: RolloutSession[] = [];
  const conflictingRoles = new Set<string>();
  const written = new Map<string, { files: SessionFile[]; session: RolloutSession }>();
  const increments: RolloutIncrement[] = [];
  const intervals: [number, number][] = [];
  const session_intervals: Record<string, [number, number][]> = Object.create(null);
  const trace: TraceEntry[] = [];
  let usage_incomplete = false;
  const note = (message: string) => {
    warnings.add(message);
  };
  if (!anchors.length) {
    note("No session anchors");
    return {
      sessions,
      conflictingRoles,
      increments,
      intervals,
      session_intervals,
      trace,
      shared,
      overlapping: [...overlapping].sort(),
      warnings: [...warnings],
      usage_incomplete: true,
    };
  }
  const prepared = refresh && inputs && prepareRolloutReads(refresh.inventory, inputs);
  const { groups, activeMissing } = indexRollouts(note, inputs, refresh?.inventory, prepared?.cursors);
  const {
    sessions: selected,
    canonical,
    roots,
    parents,
  } = sessionTree(
    groups,
    anchors,
    evidence.peerAnchors.map(({ session_id }) => session_id),
    note,
  );
  if (activeMissing && !selected.length) note("Session directory missing");
  const currentAnchors = new Set(anchors.map(canonical));
  const lifecycleAnchors = new Set(Array.from(lifecycleSessions, canonical));
  const foreign = new Set<string>();
  const rootMembership = new Map<string, boolean>();
  /** Walk known parents with cycle protection and cache whether this session shares the selected root. */
  function sharesRoot(id: string) {
    if (rootMembership.has(id)) return rootMembership.get(id);
    const seen = new Set<string>([id]);
    for (const ref of seen) {
      // An explicitly owned foreign branch cannot establish overlap by following its
      // parent back into an anchor that belongs to the current task.
      if (ref !== id && !currentAnchors.has(id) && currentAnchors.has(ref)) break;
      if (roots.has(ref) || (currentAnchors.has(ref) && !parents.has(ref))) {
        rootMembership.set(id, true);
        return true;
      }
      const parent = parents.get(ref);
      if (parent) seen.add(parent);
    }
    rootMembership.set(id, false);
    return false;
  }
  for (const peer of evidence.peerAnchors) {
    const id = canonical(peer.session_id);
    if (!currentAnchors.has(id)) foreign.add(id);
    if (sharesRoot(id)) {
      shared = true;
      if (
        Date.parse(peer.created_at) <= end &&
        start <= (peer.closed_at ? Date.parse(peer.closed_at) : captured)
      )
        overlapping.add(redactAuditText(peer.task_id));
    }
  }
  const rolesBySession = new Map<string, string[]>();
  for (const [key, value] of Object.entries(roles)) {
    const role = roleBucket(value);
    if (!role) continue;
    const id = canonical(key);
    const observed = rolesBySession.get(id) ?? [];
    observed.push(role);
    rolesBySession.set(id, observed);
  }
  const observations = selected.flatMap(({ id, files }) => {
    inputs?.checkpoint();
    let child = false;
    let started: string | undefined;
    for (const file of files) {
      child ||= Boolean(file.parent || file.subagent);
      if (file.started && (started === undefined || file.started < started)) started = file.started;
    }
    if (child && foreign.has(id)) return [];
    if (child && !started) {
      note(`Child session start is missing: ${redactAuditText(id)}`);
      usage_incomplete = true;
      return [];
    }
    if (child && started && !inWindow(started)) return [];
    return [{ id, files, child, started }];
  });
  if (prepared) {
    const files = observations.flatMap((session) => session.files);
    if (refresh?.select(files)) prepared.select(files);
    else observations.length = 0;
  }
  for (const { id, files, child, started } of observations) {
    inputs?.checkpoint();
    const observed: string[] = [];
    let unrecognizedRole = false;
    for (const file of files) {
      for (const value of file.roles) {
        if (value === null) continue;
        const role = roleBucket(value);
        if (role !== null) observed.push(role);
        else unrecognizedRole = true;
      }
    }
    for (const role of rolesBySession.get(id) ?? []) observed.push(role);
    // A controller's quality registration attests the lane synthesis, while the rollout supplies its native role.
    if (observed.includes("review-controller")) {
      const qualityHint = rolesBySession.get(id)?.includes("reviewer-quality");
      if (
        qualityHint &&
        !files.some(({ roles }) => roles.some((raw) => roleBucket(raw) === "reviewer-quality"))
      )
        observed.splice(observed.lastIndexOf("reviewer-quality"), 1);
    }
    const conflicting = new Set(observed);
    if (conflicting.size > 1) {
      note("Conflicting rollout roles");
      if ([...conflicting].some((value) => value !== "reviewer" && !value.startsWith("reviewer-")))
        conflictingRoles.add(redactAuditText(id));
    }
    const first = observed[0];
    // A lifecycle event identifies its caller and supplies a fallback for missing role metadata.
    const role =
      (first === "reviewer" ? (observed.find((value) => value.startsWith("reviewer-")) ?? first) : first) ??
      (child && (unrecognizedRole || !lifecycleAnchors.has(id)) ? "other" : "main");
    if (role === "other" && !observed.length)
      note(`Session role is missing or unknown: ${redactAuditText(id)}`);
    let encrypted_count = 0;
    let incompleteRecords = false;
    let incompleteUsage = false;
    const records = mergedRecords(
      files,
      (message) => {
        note(message);
        if (message !== "Duplicate rollout files") incompleteRecords = usage_incomplete = true;
      },
      (count) => {
        encrypted_count += count;
      },
      inputs,
      prefixes,
      prepared,
    );
    if (!records.length) continue;
    const time = sessionTime(records, note, start, end, captured);
    inputs?.checkpoint();
    const startedAt = started ?? time.started_at;
    const usage = rolloutUsage(records, id, role, (message) => {
      note(message);
      if (message !== "Actual model is missing for usage") incompleteUsage = usage_incomplete = true;
    });
    inputs?.checkpoint();
    const display = (values: string[]) => (values.length ? redactAuditText(values.join(", ")) : null);
    if (!usage.model.length) note("Session model is missing");
    if (!usage.effort.length) note("Session effort is missing");
    const measured = usage.increments.filter((increment) => {
      const inside = inWindow(increment.ts);
      if (!increment.cumulative || !increment.ts || increment.usage.total_tokens === 0) return inside;
      const from = increment.from_ts ?? startedAt;
      const first = from ? Date.parse(from) : -Infinity;
      const last = Date.parse(increment.ts);
      // A cumulative delta covers (first, last]. Only its separable requests
      // have timestamps precise enough to keep when it straddles a boundary.
      if ((inside && first < start) || (last > end && first < end)) {
        note("Cumulative usage crosses the task boundary without a separable request record");
        incompleteUsage = usage_incomplete = true;
        return false;
      }
      return inside;
    });
    if (
      measured.some(
        ({ usage }) =>
          usage.input_tokens === null || usage.cached_input_tokens === null || usage.output_tokens === null,
      )
    ) {
      note("Usage billing fields are incomplete");
      incompleteUsage = usage_incomplete = true;
    }
    const projected = createTrace(
      records.filter((record) => inWindow(record.ts)),
      id,
      role,
      includeTrace,
    );
    const session_id = redactAuditText(id);
    const clipped: [number, number][] = [];
    for (const [a, b] of time.intervals) {
      if (b >= start && a <= end) clipped.push([Math.max(start, a), Math.min(end, b)]);
    }
    session_intervals[session_id] = clipped;
    const session: RolloutSession = {
      session_id,
      parent_session_id: null,
      turns:
        time.complete && !incompleteRecords && Number.isFinite(start) && Number.isFinite(end) && start <= end
          ? clipped.length
          : null,
      encrypted_count,
      role,
      model: display(usage.model),
      effort: display(usage.effort),
      started_at: startedAt,
      ended_at: time.ended_at,
      tool_calls: projected.tool_calls,
      usage: sumUsage(measured.map((increment) => increment.usage)),
      ...(!incompleteRecords &&
        !incompleteUsage &&
        measured.length && {
          usage_by_model: usageByModel(
            measured.map(({ model, usage }) => ({
              model: model && redactAuditText(model) === model ? model : null,
              usage,
            })),
          ),
        }),
    };
    written.set(id, { files, session });
    sessions.push(session);
    for (const increment of measured) {
      const model = increment.model;
      increments.push({
        ...increment,
        session_id,
        workflow_stage:
          time.complete && !incompleteRecords
            ? workflowStage(increment, time.intervals, projected.workflow_commands)
            : undefined,
        model: model && redactAuditText(model) === model ? model : null,
      });
    }
    intervals.push(...clipped);
    for (const entry of projected.trace) trace.push(entry);
  }
  const links = archivedParents(written, canonical);
  for (const [id, parent] of links) written.get(id)!.session.parent_session_id = parent;
  if (includeTrace)
    trace.sort(
      (a, b) =>
        (a.ts ?? "\uffff").localeCompare(b.ts ?? "\uffff") || a.session_id.localeCompare(b.session_id),
    );
  usage_incomplete ||=
    !sessions.length ||
    [...warnings].some((message) =>
      /^(?:Session anchor|Missing parent|Conflicting rollout parent|Cycle in rollout)/.test(message),
    );
  return {
    sessions,
    conflictingRoles,
    increments,
    intervals,
    session_intervals,
    trace,
    shared,
    overlapping: [...overlapping].sort(),
    warnings: [...warnings].sort(),
    usage_incomplete,
  };
}
