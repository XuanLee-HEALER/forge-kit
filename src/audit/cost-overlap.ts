import type { ReadSummary } from "./cost-summary";
import { roles, stages, sumUsage, usageBuckets } from "./usage";

// Two archives may observe the same request. Only the cross-task totals use
// the union; the archived per-task measurements remain independently readable.
export function disjointMeasurements(summaries: ReadSummary[], warnings: string[]) {
  type Window = { summary: ReadSummary; start: number; end: number };
  type Overlap = { peer: ReadSummary; start: number; end: number };
  const bySession = new Map<string, Window[]>();
  for (const summary of summaries) for (const session of summary.sessions) {
    // Legacy archives covered the observed session, including records outside the task.
    const window = summary.usage_entries
      ? { start: Date.parse(summary.created_at), end: Date.parse(summary.closed_at ?? summary.captured_at) }
      : { start: session.started_at ? Date.parse(session.started_at) : -Infinity,
          end: session.ended_at ? Date.parse(session.ended_at) : Infinity };
    const peers = bySession.get(session.session_id) ?? [];
    peers.push({summary, ...window});
    bySession.set(session.session_id, peers);
  }
  const overlaps = new Map<ReadSummary, Map<string, Overlap[]>>();
  const legacyTasks = new Set<string>();
  function remember(summary: ReadSummary, session: string, overlap: Overlap) {
    const sessions = overlaps.get(summary) ?? new Map<string, Overlap[]>();
    const ranges = sessions.get(session) ?? [];
    ranges.push(overlap);
    sessions.set(session, ranges);
    overlaps.set(summary, sessions);
  }
  let shared = summaries.some(summary => summary.shared_session);
  for (const [session, group] of bySession) {
    if (group.length < 2) continue;
    shared = true;
    group.sort((a, b) => a.start - b.start);
    for (const [i, first] of group.entries()) {
      for (let j = i + 1; j < group.length; j++) {
        const next = group[j];
        if (next.start > first.end) break;
        const a = first.summary, b = next.summary;
        if (!a.usage_entries || !b.usage_entries) {
          legacyTasks.add(a.task_id);
          legacyTasks.add(b.task_id);
          continue;
        }
        const interval = { start: next.start, end: Math.min(first.end, next.end) };
        remember(a, session, { peer: b, ...interval });
        remember(b, session, { peer: a, ...interval });
      }
    }
  }
  if (shared) warnings.push("Shared session: aggregate usage counts identifiable increments once across task windows.");
  type Entry = NonNullable<ReadSummary["usage_entries"]>[number];
  type Measurement = { entry: Entry; tasks: Set<string>; usageConflict: boolean; roleConflict: boolean; stageConflict: boolean };
  const seen = new Map<string, Measurement>();
  const unknownTasks = new Set<string>();
  const result: ReadSummary[] = [];
  for (const summary of summaries) {
    const sessions = overlaps.get(summary);
    if (!sessions) { result.push(summary); continue; }
    const entries: Entry[] = [];
    let allRanges: Overlap[] | undefined;
    for (const entry of summary.usage_entries!) {
      if (!entry.key) {
        // Older entries without session identity may belong to any shared session in this task.
        const ranges = entry.session_id === undefined ? (allRanges ??= [...sessions.values()].flat()) : sessions.get(entry.session_id) ?? [];
        const time = Date.parse(entry.ts ?? "");
        for (const { peer, start, end } of ranges) if (!Number.isFinite(time) || time >= start && time <= end) {
          unknownTasks.add(summary.task_id);
          unknownTasks.add(peer.task_id);
        }
      }
      const previous = entry.key && seen.get(entry.key);
      if (previous) {
        previous.tasks.add(summary.task_id);
        previous.usageConflict ||= JSON.stringify(previous.entry.usage) !== JSON.stringify(entry.usage) || previous.entry.model !== entry.model;
        previous.roleConflict ||= previous.entry.role !== entry.role;
        previous.stageConflict ||= previous.entry.stage !== entry.stage;
        continue;
      }
      if (entry.key) seen.set(entry.key, { entry, tasks: new Set([summary.task_id]),
        usageConflict: false, roleConflict: false, stageConflict: false });
      entries.push(entry);
    }
    const values = entries.map(entry => entry.usage);
    result.push({...summary, usage: sumUsage(values),
      by_model: usageBuckets([...new Set(entries.map(entry => entry.model))], values, i => entries[i].model),
      by_role: usageBuckets(roles, values, i => entries[i].role),
      by_stage: usageBuckets(stages, values, i => entries[i].stage)});
  }
  const disputedUsage = new Set<string>(), disputedRoles = new Set<string>(), disputedStages = new Set<string>();
  for (const item of seen.values()) for (const id of item.tasks) {
    if (item.usageConflict) disputedUsage.add(id);
    if (item.roleConflict) disputedRoles.add(id);
    if (item.stageConflict) disputedStages.add(id);
  }
  function disclose(tasks: Set<string>, detail: string) {
    if (tasks.size) warnings.push(`${detail} Affected tasks: ${[...tasks].sort().join(", ")}.`);
  }
  disclose(legacyTasks, "Shared session: overlapping older audit data lacks increment identities. Exact aggregate usage is unavailable.");
  disclose(unknownTasks, "Overlapping usage lacks a stable identity. Exact aggregate usage is unavailable.");
  disclose(disputedUsage, "Overlapping usage has conflicting measurements. Exact aggregate usage is unavailable.");
  disclose(disputedRoles, "Overlapping usage has conflicting role attribution. Exact aggregate role usage and shares are unavailable.");
  disclose(disputedStages, "Overlapping usage has conflicting stage attribution. Exact aggregate stage usage and shares are unavailable.");
  return { summaries: legacyTasks.size || unknownTasks.size || disputedUsage.size ? null : result,
    roleConflict: disputedRoles.size > 0, stageConflict: disputedStages.size > 0 };
}
