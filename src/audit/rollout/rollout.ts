import { redactAuditText } from "../../shared/redact";
import { string, timestamp, turnId, type RolloutRecord } from "./rollout-record";
import { rolloutUsage } from "./rollout-usage";
import { usageIdentityKey } from "./rollout-requests";
import type { MirrorIdentity, RolloutIncrement, RolloutUsage } from "./rollout-usage-types";
import { createTrace, type TraceEntry } from "../archive/trace";
import { roles as auditRoles, sumUsage } from "../cost/usage";
import type { Evidence } from "../archive/summary-evidence";

import { indexRollouts, mergedRecords, type Note, type SessionFile } from "./rollout-files";
import { archivedParents, sessionTree } from "./rollout-tree";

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
};

/** Read mirror keys only for unambiguous sessions with complete, non-conflicting usage evidence. */
export function readMirrorIdentities(sessions: Set<string>) {
  const result = new Map<string, { mirrors: MirrorIdentity[]; observed: Map<string, string | null> }>();
  const selected = new Map<string, SessionFile[] | null>();
  for (const [id, files] of indexRollouts(() => {})) {
    const session = redactAuditText(id);
    if (sessions.has(session)) selected.set(session, selected.has(session) ? null : files);
  }
  for (const [session, files] of selected) {
    if (!files) continue;
    let incomplete = false;
    const records = mergedRecords(
      files,
      (message) => {
        if (message !== "Duplicate rollout files") incomplete = true;
      },
      () => {
        incomplete = true;
      },
    );
    if (incomplete || !records.length) continue;
    const mirrors: MirrorIdentity[] = [];
    const id = files[0].id!;
    const { increments } = rolloutUsage(
      records,
      id,
      "main",
      (message) => {
        if (message.startsWith("Conflicting")) incomplete = true;
      },
      (mirror) => mirrors.push(mirror),
    );
    if (incomplete) continue;
    const observed = new Map<string, string | null>();
    for (const { identity, ts } of increments) {
      const key = usageIdentityKey(session, identity);
      if (key) observed.set(key, observed.has(key) ? null : ts);
    }
    result.set(session, { mirrors, observed });
  }
  return result;
}

const knownRoles = new Set<string>(auditRoles);

/** Normalize known role spellings, including the historical bare reviewer subroles. */
function roleBucket(raw: string | null) {
  if (!raw) return null;
  const value = raw.toLowerCase().trim();
  if (knownRoles.has(value)) return value;
  if (knownRoles.has("reviewer-" + value)) return "reviewer-" + value;
  return null;
}

/** Collect session timestamp bounds and paired turn intervals, reporting incomplete boundaries. */
function sessionTime(records: RolloutRecord[], note: Note) {
  let started_at: string | null = null,
    ended_at: string | null = null;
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
      if (starts.has(id) || completed.has(id) || !(start ?? ts)) complete = false;
      if (start ?? ts) starts.set(id, (start ?? ts)!);
    } else if (["task_complete", "task_completed", "turn_completed", "turn_aborted"].includes(kind)) {
      const paired = starts.get(id);
      const from = start ?? paired;
      const to = timestamp(payload.completed_at) ?? ts;
      if (from && to && from <= to) intervals.push([Date.parse(from), Date.parse(to)]);
      else {
        complete = false;
        note("Turn boundary is missing or inconsistent");
      }
      if ((start && paired && start !== paired) || completed.has(id)) complete = false;
      if (explicitId) completed.add(explicitId);
      starts.delete(id);
    }
  }
  if (starts.size || !intervals.length) note("Turn boundaries are incomplete");
  if (!started_at || !ended_at) note("Session timestamps are missing");
  return { started_at, ended_at, intervals, complete: complete && !starts.size && intervals.length > 0 };
}

/** Attribute captured records and usage to task anchors within their time window. Trace inclusion is optional. */
export function readRollouts(evidence: Evidence, captured: number, includeTrace: boolean) {
  const { anchors, lifecycleSessions, roles, task } = evidence;
  const start = Date.parse(task.created_at),
    end = task.closed_at ? Date.parse(task.closed_at) : captured;
  const inWindow = (ts: string | null) => ts !== null && Date.parse(ts) >= start && Date.parse(ts) <= end;
  const overlapping = new Set<string>();
  let shared = false;
  const warnings = new Set<string>();
  const sessions: RolloutSession[] = [];
  const written = new Map<string, { files: SessionFile[]; session: RolloutSession }>();
  const increments: RolloutIncrement[] = [];
  const intervals: [number, number][] = [];
  const session_intervals: Record<string, [number, number][]> = Object.create(null);
  const trace: TraceEntry[] = [];
  let usage_incomplete = false;
  let encrypted = 0;
  const note = (message: string) => {
    warnings.add(message);
  };
  if (!anchors.length) {
    note("No session anchors");
    return {
      sessions,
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
  const { sessions: selected, canonical, roots, parents } = sessionTree(indexRollouts(note), anchors, note);
  const currentAnchors = new Set(anchors.map(canonical));
  const lifecycleAnchors = new Set(Array.from(lifecycleSessions, canonical));
  const foreign = new Set<string>();
  const rootMembership = new Map<string, boolean>();
  /** Walk known parents with cycle protection and cache whether this session shares the selected root. */
  function sharesRoot(id: string) {
    if (rootMembership.has(id)) return rootMembership.get(id);
    const seen = new Set<string>([id]);
    for (const ref of seen) {
      if (roots.has(ref) || (currentAnchors.has(ref) && !parents.has(ref))) {
        rootMembership.set(id, true);
        return true;
      }
      for (const parent of parents.get(ref) ?? []) seen.add(parent);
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
  for (const { id, files } of selected) {
    let child = false;
    let started: string | undefined;
    for (const file of files) {
      child ||= Boolean(file.parent || file.subagent);
      if (file.started && (started === undefined || file.started < started)) started = file.started;
    }
    if (child && foreign.has(id)) continue;
    if (child && !started) {
      note(`Child session start is missing: ${redactAuditText(id)}`);
      usage_incomplete = true;
      continue;
    }
    if (child && started && !inWindow(started)) continue;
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
    const conflicting = new Set(observed);
    if (conflicting.size > 1) note("Conflicting rollout roles");
    const first = observed[0];
    // A lifecycle event identifies its caller and supplies a fallback for missing role metadata.
    const role =
      (first === "reviewer" ? (observed.find((value) => value.startsWith("reviewer-")) ?? first) : first) ??
      (child && (unrecognizedRole || !lifecycleAnchors.has(id)) ? "other" : "main");
    if (role === "other" && !observed.length)
      note(`Session role is missing or unknown: ${redactAuditText(id)}`);
    let encrypted_count = 0;
    let incompleteRecords = false;
    const records = mergedRecords(
      files,
      (message) => {
        note(message);
        if (message !== "Duplicate rollout files") incompleteRecords = usage_incomplete = true;
      },
      (count) => {
        encrypted_count += count;
      },
    );
    encrypted += encrypted_count;
    if (!records.length) continue;
    const time = sessionTime(records, note);
    const startedAt = started ?? time.started_at;
    const usage = rolloutUsage(records, id, role, (message) => {
      note(message);
      if (message !== "Actual model is missing for usage") usage_incomplete = true;
    });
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
        usage_incomplete = true;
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
      usage_incomplete = true;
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
    };
    written.set(id, { files, session });
    sessions.push(session);
    for (const increment of measured) {
      const model = increment.model;
      increments.push({
        ...increment,
        session_id,
        model: model && redactAuditText(model) === model ? model : null,
      });
    }
    intervals.push(...clipped);
    session_intervals[session_id] = clipped;
    for (const entry of projected.trace) trace.push(entry);
  }
  const links = archivedParents(written, canonical);
  for (const [id, parent] of links) written.get(id)!.session.parent_session_id = parent;
  if (includeTrace)
    trace.sort(
      (a, b) =>
        (a.ts ?? "\uffff").localeCompare(b.ts ?? "\uffff") || a.session_id.localeCompare(b.session_id),
    );
  if (encrypted) note(`Rollout skipped ${encrypted} encrypted record(s)`);
  usage_incomplete ||=
    !sessions.length ||
    [...warnings].some((message) =>
      /^(?:Session anchor|Missing parent|Conflicting rollout parent|Cycle in rollout)/.test(message),
    );
  return {
    sessions,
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
