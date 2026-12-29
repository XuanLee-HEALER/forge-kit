import { object, string, timestamp, turnId, type RolloutRecord } from "../../rollout/rollout-record";
import { mergeRolloutRecords } from "../../rollout/rollout-files";
import { rolloutUsage } from "../../ledger/rollout/rollout-usage";
import { sumUsage, usageByModel } from "../../ledger/cost-facts/usage";
import { priceModelUsage } from "../../ledger/cost/cost-metrics";
import type { ModelsConfig } from "../../workbench/config";
import { sha256Hex } from "../../shared/hash";
import { scopeAllows, scopeIncludesSpan, type SessionScope } from "./scope";
import type { BoundSessionFile } from "./session-file";

import {
  type SessionStats,
  type SessionStatus,
  safeCount,
  displayField,
  unknownStats,
  sessionUsage,
} from "./statistics-fields";
import {
  type Cursor,
  type Observation,
  type Range,
  starts,
  finishes,
  toolRecord,
  update,
} from "./statistics-cursor";
export {
  type SessionStatus,
  type SessionUsage,
  type SessionNode,
  safeCount,
  sessionUsage,
  displayField,
  unknownStats,
} from "./statistics-fields";
export { invalidateStatistics } from "./statistics-cursor";
type Note = (warning: string) => void;
type AccountingCopy = { file: BoundSessionFile; headerDigest: string; active: boolean };
function overlapsScope(scope: SessionScope, range: Range | null): boolean {
  if (!range) return false;
  const start = Math.max(scope.start, Date.parse(range.first));
  const end = Math.min(scope.end, Date.parse(range.last));
  return start <= end && !scope.excluded.some((window) => window.start <= start && window.end >= end);
}
/** Project only authorized lifecycle, call, encryption and usage records. */
export function sessionStats(
  file: BoundSessionFile,
  headerDigest: string,
  id: string,
  role: string,
  scope: SessionScope,
  started: string | null,
  note: Note,
  pricing: ModelsConfig["pricing"],
  captureCopies?: { primaryActive: boolean; mirrors: readonly AccountingCopy[] | null },
): { stats: SessionStats; activity: string | null } {
  const stats = unknownStats(true);
  let cursor: Cursor;
  try {
    cursor = update(file, headerDigest);
  } catch {
    note("A session file or directory could not be safely read.");
    return { stats: unknownStats(false), activity: null };
  }

  const { overflow } = cursor;
  if (overflow) note("Session statistics reached their reading limit.");
  if (cursor.incomplete) note("Some session records could not be read safely; statistics may be incomplete.");
  const records: RolloutRecord[] = [];
  const ordinalRecords = new Map<number, string>();
  const observedTurns = new Set<string>();
  const calls = new Set<string>();
  const models = new Set<string>();
  const efforts = new Set<string>();
  let incomplete = cursor.incomplete || overflow !== null;
  let callsIncomplete = false;
  let activity: string | null = null;
  let lastEnd: string | null = null;
  let first: string | null = scopeAllows(scope, started) ? started : null;
  let encrypted = 0;
  let implicit = 0;
  let currentTurn: string | null = null;
  let phase: SessionStatus = "unknown";
  const lostLifecycle = overlapsScope(scope, overflow?.lifecycle ?? null);
  const observeTime = (ts: string) => {
    if (!activity || ts > activity) activity = ts;
    if (!first || ts < first) first = ts;
  };
  const project = ({ record, encrypted: cipher, digest }: Observation, trackLifecycle: boolean) => {
    const { ts, type, payload, ordinal } = record;
    if (ordinal !== null) {
      digest ??= sha256Hex(JSON.stringify(record));
      const prior = ordinalRecords.get(ordinal);
      if (prior) {
        if (prior !== digest) incomplete = true;
        return;
      }
      ordinalRecords.set(ordinal, digest);
    }
    const inside = scopeAllows(scope, ts);
    if (!overflow && !cipher) records.push(record);
    if (!inside || !ts) return;
    observeTime(ts);
    if (cipher) {
      encrypted++;
      return;
    }
    const kind = string(payload.type) ?? "";
    if (
      type === "session_meta" ||
      type === "turn_context" ||
      kind === "thread_settings_applied" ||
      type === "token_usage_record" ||
      kind === "token_usage_record"
    ) {
      const settings = kind === "thread_settings_applied" ? object(payload.thread_settings) : payload;
      const model = displayField(settings.model);
      const effort = displayField(settings.effort ?? settings.reasoning_effort);
      if (model) models.add(model);
      if (effort) efforts.add(effort);
    }
    if (trackLifecycle && type === "event_msg" && (starts.has(kind) || finishes.has(kind))) {
      const turn = turnId(payload);
      if (starts.has(kind)) {
        const key =
          turn ??
          (ordinal === null
            ? "implicit:" + (phase === "running" ? implicit : ++implicit)
            : "ordinal:" + ordinal);
        if (!observedTurns.has(key)) {
          observedTurns.add(key);
          currentTurn = key;
          phase = "running";
          lastEnd = null;
        }
      } else {
        const key: string = turn ?? currentTurn ?? "finish:" + (ordinal ?? ts);
        observedTurns.add(key);
        if (currentTurn === key || phase !== "running") {
          currentTurn = key;
          phase = kind === "turn_aborted" ? "aborted" : "completed";
          const ended = timestamp(payload.completed_at) ?? ts;
          lastEnd = scopeAllows(scope, ended) ? ended : null;
        }
      }
    }
    if (toolRecord(type, kind)) {
      const key =
        string(payload.call_id) ?? string(payload.id) ?? (ordinal !== null ? "ordinal:" + ordinal : null);
      if (key) calls.add(key);
      else callsIncomplete = true;
    }
  };
  for (const fact of cursor.facts) project(fact, true);
  if (overflow) {
    if (overflow.activity && scopeAllows(scope, overflow.activity.first))
      observeTime(overflow.activity.first);
    if (overflow.activity && scopeAllows(scope, overflow.activity.last)) observeTime(overflow.activity.last);
    if (overflow.lifecycle && scopeAllows(scope, overflow.lifecycle.first))
      observeTime(overflow.lifecycle.first);
    if (overflow.lifecycle && scopeAllows(scope, overflow.lifecycle.last))
      observeTime(overflow.lifecycle.last);
    if (lostLifecycle) {
      phase = "unknown";
      currentTurn = null;
      lastEnd = null;
    }
    for (const { fact, line } of overflow.milestones)
      project(fact, !lostLifecycle || line > overflow.lifecycleGap);
  }

  let accountingRecords = records;
  const unreconciled = () => {
    incomplete = true;
    note("Some session token usage could not be reconciled.");
  };
  if (captureCopies && !incomplete) {
    const { primaryActive, mirrors } = captureCopies;
    if (mirrors === null) unreconciled();
    else if (mirrors.length) {
      const copies = [{ active: primaryActive, records }];
      for (const mirror of mirrors) {
        try {
          const copy = update(mirror.file, mirror.headerDigest);
          if (copy.incomplete || copy.overflow) {
            unreconciled();
            break;
          }
          copies.push({
            active: mirror.active,
            records: copy.facts.flatMap(({ record, encrypted }) => (encrypted ? [] : [record])),
          });
        } catch {
          unreconciled();
          break;
        }
      }
      if (!incomplete)
        accountingRecords = mergeRolloutRecords(copies, (warning) => {
          if (warning !== "Duplicate rollout files") unreconciled();
        });
    }
  }

  const used = rolloutUsage(accountingRecords, id, role, (warning) => {
    if (warning !== "Actual model is missing for usage" && warning !== "Token usage is missing") {
      unreconciled();
    }
  });
  const usable = used.increments.filter((increment) => {
    if (!scopeAllows(scope, increment.ts)) return false;
    if (
      !increment.cumulative ||
      increment.usage.total_tokens === 0 ||
      scopeIncludesSpan(scope, increment.from_ts ?? started, increment.ts)
    )
      return true;
    incomplete = true;
    note("Some session token usage crosses a task boundary.");
    return false;
  });
  stats.model = displayField([...models].join(", "));
  stats.effort = displayField([...efforts].join(", "));
  stats.status = phase;
  stats.started_at = first;
  stats.ended_at = lastEnd;
  stats.duration_ms = first && lastEnd ? safeCount(Date.parse(lastEnd) - Date.parse(first)) : null;
  stats.turns = cursor.incomplete || lostLifecycle ? null : observedTurns.size;
  stats.tool_calls =
    callsIncomplete || cursor.incomplete || overlapsScope(scope, overflow?.tools ?? null) ? null : calls.size;
  stats.encrypted_count =
    cursor.incomplete || overlapsScope(scope, overflow?.encrypted ?? null) ? null : encrypted;
  if (!incomplete) {
    stats.usage = sessionUsage(sumUsage(usable.map((increment) => increment.usage)));
    if (
      usable.every(
        ({ usage }) =>
          usage.uncached_input_tokens !== null &&
          usage.cached_input_tokens !== null &&
          usage.output_tokens !== null,
      )
    )
      stats.estimated_cost_usd = priceModelUsage(usageByModel(usable), pricing);
  }
  return { stats, activity };
}
