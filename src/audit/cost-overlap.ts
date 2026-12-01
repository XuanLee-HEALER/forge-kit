import type { ReadSummary } from "./cost-summary";
import { roles, stages, sumUsage, usageBuckets } from "./usage";

// Two archives may observe the same request. Only the cross-task totals use
// the union; the archived per-task measurements remain independently readable.
export function disjointMeasurements(summaries: ReadSummary[], warnings: string[]) {
  type Window = { summary: ReadSummary; start: number; end: number };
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
  const overlaps = new Map<ReadSummary, [number, number][]>();
  let shared = summaries.some(summary => summary.shared_session);
  for (const group of bySession.values()) {
    if (group.length < 2) continue;
    shared = true;
    group.sort((a, b) => a.start - b.start);
    for (const [i, first] of group.entries()) {
      for (let j = i + 1; j < group.length; j++) {
        const next = group[j];
        if (next.start > first.end) break;
        const a = first.summary, b = next.summary;
        if (!a.usage_entries || !b.usage_entries) {
          warnings.push("Shared session: overlapping older audit data lacks increment identities. Exact aggregate usage is unavailable.");
          return null;
        }
        const interval: [number, number] = [next.start, Math.min(first.end, next.end)];
        for (const item of [a, b]) {
          const ranges = overlaps.get(item) ?? [];
          ranges.push(interval);
          overlaps.set(item, ranges);
        }
      }
    }
  }
  if (shared) warnings.push("Shared session: aggregate usage counts identifiable increments once across task windows.");
  type Entry = NonNullable<ReadSummary["usage_entries"]>[number];
  const seen = new Map<string, Entry>();
  const result: ReadSummary[] = [];
  for (const summary of summaries) {
    const ranges = overlaps.get(summary);
    if (!ranges) { result.push(summary); continue; }
    const entries: Entry[] = [];
    for (const entry of summary.usage_entries!) {
      const time = Date.parse(entry.ts ?? "");
      if (!entry.key && ranges.some(([lo, hi]) => time >= lo && time <= hi)) {
        warnings.push("Overlapping usage lacks a stable identity. Exact aggregate usage is unavailable.");
        return null;
      }
      const previous = entry.key && seen.get(entry.key);
      if (previous) {
        if (JSON.stringify(previous.usage) !== JSON.stringify(entry.usage) || previous.model !== entry.model) {
          warnings.push("Overlapping usage has conflicting measurements. Exact aggregate usage is unavailable.");
          return null;
        }
        continue;
      }
      if (entry.key) seen.set(entry.key, entry);
      entries.push(entry);
    }
    const values = entries.map(entry => entry.usage);
    result.push({...summary, usage: sumUsage(values),
      by_model: usageBuckets([...new Set(entries.map(entry => entry.model))], values, i => entries[i].model),
      by_role: usageBuckets(roles, values, i => entries[i].role),
      by_stage: usageBuckets(stages, values, i => entries[i].stage)});
  }
  return result;
}
