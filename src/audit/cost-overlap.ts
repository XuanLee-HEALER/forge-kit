import type { ReadSummary } from "./cost-summary";
import { readMirrorIdentities } from "./rollout";
import { roles, stages, sumUsage, usageBuckets } from "./usage";

type Entry = NonNullable<ReadSummary["usage_entries"]>[number];
type SharedWindow = { session: string; a: ReadSummary; b: ReadSummary; start: number; end: number };

function sharedMirrorKeys(windows: SharedWindow[], unknownTasks: Set<string>) {
  const aliases = new Map<Entry, string>();
  const differing = windows.flatMap(({ session, a, b, start, end }) => {
    const keysInWindow = (summary: ReadSummary) => new Map(summary.usage_entries!
      .filter((entry): entry is Entry & { key: string } => {
        const at = Date.parse(entry.ts ?? "");
        return entry.key !== null && entry.session_id === session && at >= start && at <= end;
      }).map(entry => [entry.key, entry]));
    const left = keysInWindow(a), right = keysInWindow(b);
    for (const key of left.keys()) if (right.delete(key)) left.delete(key);
    return left.size && right.size ? [{ session, a, b, left, right }] : [];
  });
  if (!differing.length) return aliases;
  const sources = readMirrorIdentities(new Set(differing.map(window => window.session)));
  for (const { session, a, b, left, right } of differing) {
    const source = sources.get(session);
    const reconciled = new Set<Entry>();
    for (const mirror of source?.mirrors ?? []) {
      const completeAt = Date.parse(mirror.completeTs);
      const full = (summary: ReadSummary, entry?: Entry) =>
        entry?.ts === mirror.nativeTs && Date.parse(summary.captured_at) >= completeAt;
      function reconcile(earlier: ReadSummary, later: ReadSummary, oldEntries: Map<string, Entry>, newEntries: Map<string, Entry>) {
        const current = newEntries.get(mirror.current);
        if (!current || !full(later, current)) return;
        const legacy = mirror.legacy && oldEntries.get(mirror.legacy);
        if (legacy && full(earlier, legacy)) {
          aliases.set(legacy, mirror.current);
          reconciled.add(legacy);
          reconciled.add(current);
          return;
        }
        const first = mirror.first && oldEntries.get(mirror.first);
        if (first && first.ts === mirror.firstTs && Date.parse(earlier.captured_at) <= Date.parse(later.captured_at)) {
          unknownTasks.add(earlier.task_id);
          unknownTasks.add(later.task_id);
        }
      }
      reconcile(a, b, left, right);
      reconcile(b, a, right, left);
    }
    const remaining = [left, right].map(entries => [...entries].filter(([, entry]) => !reconciled.has(entry)));
    // Raw replay can prove that both archives observed separate increments.
    // The capture time cannot show which exporter records had been written.
    if (remaining.every(entries => entries.length) && remaining.some(entries =>
      entries.some(([key, entry]) => source?.observed.get(key) !== entry.ts))) {
      unknownTasks.add(a.task_id);
      unknownTasks.add(b.task_id);
    }
  }
  return aliases;
}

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
  const sharedWindows: SharedWindow[] = [];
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
        sharedWindows.push({ session, a, b, ...interval });
        remember(a, session, { peer: b, ...interval });
        remember(b, session, { peer: a, ...interval });
      }
    }
  }
  if (shared) warnings.push("Shared session: aggregate usage counts identifiable increments once across task windows.");
  type Measurement = { entry: Entry; tasks: Set<string>; usageConflict: boolean; roleConflict: boolean; stageConflict: boolean };
  const seen = new Map<string, Measurement>();
  const unknownTasks = new Set<string>();
  const aliases = sharedMirrorKeys(sharedWindows, unknownTasks);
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
      const key = aliases.get(entry) ?? entry.key;
      const previous = key && seen.get(key);
      if (previous) {
        previous.tasks.add(summary.task_id);
        previous.usageConflict ||= JSON.stringify(previous.entry.usage) !== JSON.stringify(entry.usage) || previous.entry.model !== entry.model;
        previous.roleConflict ||= previous.entry.role !== entry.role;
        previous.stageConflict ||= previous.entry.stage !== entry.stage;
        continue;
      }
      if (key) seen.set(key, { entry, tasks: new Set([summary.task_id]),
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
  disclose(unknownTasks, "Overlapping usage lacks a stable identity. Exact aggregate usage is unavailable. Re-archive from the original rollout to recover.");
  disclose(disputedUsage, "Overlapping usage has conflicting measurements. Exact aggregate usage is unavailable.");
  disclose(disputedRoles, "Overlapping usage has conflicting role attribution. Exact aggregate role usage and shares are unavailable.");
  disclose(disputedStages, "Overlapping usage has conflicting stage attribution. Exact aggregate stage usage and shares are unavailable.");
  return { summaries: legacyTasks.size || unknownTasks.size || disputedUsage.size ? null : result,
    roleConflict: disputedRoles.size > 0, stageConflict: disputedStages.size > 0 };
}
