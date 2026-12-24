import type { ReadSummary } from "../archive-schema/cost-summary";
import { readMirrorIdentities } from "../rollout/rollout-mirrors";
import {
  accountingRoles,
  roles,
  rolesBeforeExecutor,
  stages,
  sumUsage,
  usageBuckets,
} from "../cost-facts/usage";

type Entry = NonNullable<ReadSummary["usage_entries"]>[number];
type IndexedEntries = Map<string | Entry, Entry>;
type SharedWindow = { session: string; a: ReadSummary; b: ReadSummary; start: number; end: number };

function spansWindow(first: Entry, second: Entry, { start, end }: SharedWindow) {
  const a = Date.parse(first.ts ?? ""),
    b = Date.parse(second.ts ?? "");
  return Math.max(a, b) >= start && Math.min(a, b) <= end;
}

function sharedMirrorKeys(windows: SharedWindow[], unknownTasks: Set<string>) {
  const aliases = new Map<string, { current: string; ts: string }>();
  const identity = (entry: Entry) => {
    const alias = entry.key ? aliases.get(entry.key) : undefined;
    return alias?.ts === entry.ts ? alias.current : entry.key;
  };
  // Entries without a key remain distinct observations for the uncertainty check.
  const indexKey = (entry: Entry) => identity(entry) ?? entry;
  const entriesBySummary = new Map<ReadSummary, Map<string, IndexedEntries>>();
  function keysFor(summary: ReadSummary, session: string) {
    let sessions = entriesBySummary.get(summary);
    if (!sessions) {
      sessions = new Map();
      entriesBySummary.set(summary, sessions);
      for (const entry of summary.usage_entries!) {
        if (!entry.session_id) continue;
        let entries = sessions.get(entry.session_id);
        if (!entries) {
          entries = new Map();
          sessions.set(entry.session_id, entries);
        }
        entries.set(entry.key ?? entry, entry);
      }
    }
    return sessions.get(session) ?? new Map<string | Entry, Entry>();
  }

  const differing = windows.flatMap((window) => {
    const left = keysFor(window.a, window.session),
      right = keysFor(window.b, window.session);
    if (![...left.keys()].some((key) => !right.has(key)) || ![...right.keys()].some((key) => !left.has(key)))
      return [];
    return [{ window, left, right }];
  });
  if (!differing.length) return identity;

  const sources = readMirrorIdentities(new Set(differing.map(({ window }) => window.session)));
  const unresolved = new Set<string>();
  for (const { window, left, right } of differing) {
    const { session, a, b } = window;
    for (const mirror of sources.get(session)?.mirrors ?? []) {
      const completeAt = Date.parse(mirror.completeTs);
      const full = (summary: ReadSummary, entry?: Entry) =>
        entry?.ts === mirror.nativeTs && Date.parse(summary.captured_at) >= completeAt;
      function reconcile(
        earlier: ReadSummary,
        later: ReadSummary,
        oldEntries: IndexedEntries,
        newEntries: IndexedEntries,
      ) {
        const current = newEntries.get(mirror.current);
        if (!current || !full(later, current) || oldEntries.has(mirror.current)) return;
        const legacy = mirror.legacy ? oldEntries.get(mirror.legacy) : undefined;
        if (mirror.legacy && legacy && full(earlier, legacy) && spansWindow(legacy, current, window)) {
          aliases.set(mirror.legacy, { current: mirror.current, ts: mirror.nativeTs });
          return;
        }
        const first = mirror.first ? oldEntries.get(mirror.first) : undefined;
        if (
          first &&
          first.ts === mirror.firstTs &&
          spansWindow(first, current, window) &&
          Date.parse(earlier.captured_at) <= Date.parse(later.captured_at)
        ) {
          unresolved.add(earlier.task_id);
          unresolved.add(later.task_id);
        }
      }
      reconcile(a, b, left, right);
      reconcile(b, a, right, left);
    }
  }

  for (const task of unresolved) unknownTasks.add(task);
  for (const { window, left, right } of differing) {
    const { session, a, b } = window;
    const source = sources.get(session);
    const leftKeys = new Set([...left.values()].map(indexKey));
    const rightKeys = new Set([...right.values()].map(indexKey));
    const leftOnly = [...left.values()].filter((entry) => !rightKeys.has(indexKey(entry)));
    const rightOnly = [...right.values()].filter((entry) => !leftKeys.has(indexKey(entry)));
    const observed = (entry: Entry) => entry.key !== null && source?.observed.get(entry.key) === entry.ts;

    // Time proximity limits the missing-evidence diagnostic when playback
    // cannot confirm two distinct requests. Only raw identities can merge keys.
    const closeEnough = 1_000;
    const bySecond = new Map<number, { all: Entry[]; unobserved: Entry[] }>();
    for (const entry of rightOnly) {
      const at = Date.parse(entry.ts ?? "");
      if (!(at > window.start - closeEnough && at < window.end + closeEnough)) continue;
      const second = Math.floor(at / closeEnough);
      const bucket = bySecond.get(second) ?? { all: [], unobserved: [] };
      bucket.all.push(entry);
      if (!observed(entry)) bucket.unobserved.push(entry);
      bySecond.set(second, bucket);
    }
    if (
      leftOnly.some((first) => {
        const at = Date.parse(first.ts ?? "");
        const second = Math.floor(at / closeEnough);
        const candidates = observed(first) ? "unobserved" : "all";
        return [second - 1, second, second + 1].some((bucket) =>
          bySecond
            .get(bucket)
            ?.[candidates].some(
              (other) =>
                Math.abs(at - Date.parse(other.ts ?? "")) < closeEnough &&
                spansWindow(first, other, window) &&
                (!first.model || !other.model || first.model === other.model) &&
                (["input_tokens", "output_tokens", "total_tokens"] as const).every(
                  (field) =>
                    first.usage[field] === null ||
                    other.usage[field] === null ||
                    first.usage[field] === other.usage[field],
                ),
            ),
        );
      })
    ) {
      unknownTasks.add(a.task_id);
      unknownTasks.add(b.task_id);
    }
  }
  return identity;
}

// Two archives may observe the same request. Only the cross-task totals use
// the union; the archived per-task measurements remain independently readable.
export function disjointMeasurements(summaries: ReadSummary[], warnings: string[]) {
  type Window = { summary: ReadSummary; start: number; end: number };
  type Overlap = { peer: ReadSummary; start: number; end: number };
  const bySession = new Map<string, Window[]>();
  for (const summary of summaries)
    for (const session of summary.sessions) {
      // Legacy archives covered the observed session, including records outside the task.
      const window = summary.usage_entries
        ? { start: Date.parse(summary.created_at), end: Date.parse(summary.closed_at ?? summary.captured_at) }
        : {
            start: session.started_at ? Date.parse(session.started_at) : -Infinity,
            end: session.ended_at ? Date.parse(session.ended_at) : Infinity,
          };
      const peers = bySession.get(session.session_id) ?? [];
      peers.push({ summary, ...window });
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
  let shared = summaries.some((summary) => summary.shared_session);
  for (const [session, group] of bySession) {
    if (group.length < 2) continue;
    shared = true;
    group.sort((a, b) => a.start - b.start);
    for (const [i, first] of group.entries()) {
      for (let j = i + 1; j < group.length; j++) {
        const next = group[j];
        if (next.start > first.end) break;
        const a = first.summary,
          b = next.summary;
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
  if (shared)
    warnings.push("Shared session: aggregate usage counts identifiable increments once across task windows.");
  type Measurement = {
    entry: Entry;
    tasks: Set<string>;
    usageConflict: boolean;
    roleConflict: boolean;
    stageConflict: boolean;
  };
  const seen = new Map<string, Measurement>();
  const unknownTasks = new Set<string>();
  const mirrorKey = sharedMirrorKeys(sharedWindows, unknownTasks);
  const result: ReadSummary[] = [];
  for (const summary of summaries) {
    const sessions = overlaps.get(summary);
    if (!sessions) {
      result.push(summary);
      continue;
    }
    const entries: Entry[] = [];
    let allRanges: Overlap[] | undefined;
    for (const entry of summary.usage_entries!) {
      if (!entry.key) {
        // Older entries without session identity may belong to any shared session in this task.
        const ranges =
          entry.session_id === undefined
            ? (allRanges ??= [...sessions.values()].flat())
            : (sessions.get(entry.session_id) ?? []);
        const time = Date.parse(entry.ts ?? "");
        for (const { peer, start, end } of ranges)
          if (!Number.isFinite(time) || (time >= start && time <= end)) {
            unknownTasks.add(summary.task_id);
            unknownTasks.add(peer.task_id);
          }
      }
      const key = mirrorKey(entry);
      const previous = key && seen.get(key);
      if (previous) {
        previous.tasks.add(summary.task_id);
        previous.usageConflict ||=
          JSON.stringify(previous.entry.usage) !== JSON.stringify(entry.usage) ||
          previous.entry.model !== entry.model;
        previous.roleConflict ||= previous.entry.role !== entry.role;
        previous.stageConflict ||= previous.entry.stage !== entry.stage;
        continue;
      }
      if (key)
        seen.set(key, {
          entry,
          tasks: new Set([summary.task_id]),
          usageConflict: false,
          roleConflict: false,
          stageConflict: false,
        });
      entries.push(entry);
    }
    const values = entries.map((entry) => entry.usage);
    // Keep an absent historical executor bucket eligible for the cost report's zero default.
    const roleKeys = summary.by_role["review-controller"]
      ? accountingRoles
      : summary.by_role.executor
        ? roles
        : rolesBeforeExecutor;
    result.push({
      ...summary,
      usage: sumUsage(values),
      by_model: usageBuckets(
        [...new Set(entries.map((entry) => entry.model))],
        values,
        (i) => entries[i].model,
      ),
      by_role: usageBuckets(roleKeys, values, (i) => entries[i].role),
      by_stage: usageBuckets(stages, values, (i) => entries[i].stage),
    });
  }
  const disputedUsage = new Set<string>(),
    disputedRoles = new Set<string>(),
    disputedStages = new Set<string>();
  for (const item of seen.values())
    for (const id of item.tasks) {
      if (item.usageConflict) disputedUsage.add(id);
      if (item.roleConflict) disputedRoles.add(id);
      if (item.stageConflict) disputedStages.add(id);
    }
  function disclose(tasks: Set<string>, detail: string) {
    if (tasks.size) warnings.push(`${detail} Affected tasks: ${[...tasks].sort().join(", ")}.`);
  }
  disclose(
    legacyTasks,
    "Shared session: overlapping older audit data lacks increment identities. Exact aggregate usage is unavailable.",
  );
  disclose(
    unknownTasks,
    "Overlapping usage lacks a stable identity. Exact aggregate usage is unavailable. Re-archive from the original rollout to recover.",
  );
  disclose(
    disputedUsage,
    "Overlapping usage has conflicting measurements. Exact aggregate usage is unavailable.",
  );
  disclose(
    disputedRoles,
    "Overlapping usage has conflicting role attribution. Exact aggregate role usage and shares are unavailable.",
  );
  disclose(
    disputedStages,
    "Overlapping usage has conflicting stage attribution. Exact aggregate stage usage and shares are unavailable.",
  );
  return {
    summaries: legacyTasks.size || unknownTasks.size || disputedUsage.size ? null : result,
    roleConflict: disputedRoles.size > 0,
    stageConflict: disputedStages.size > 0,
  };
}
