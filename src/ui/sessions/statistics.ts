import { object, string, timestamp, turnId, type RolloutRecord } from "../../audit/rollout/rollout-record";
import { mergeRolloutRecords } from "../../audit/rollout/rollout-files";
import { isActiveCapture } from "./graph";
import type { Capture } from "./discovery";
import { rolloutUsage } from "../../audit/rollout/rollout-usage";
import { sumUsage, tokenFields, usageByModel } from "../../audit/cost/usage";
import { priceModelUsage } from "../../audit/cost/cost-metrics";
import type { ModelsConfig } from "../../workbench/config";
import { sha256Hex } from "../../shared/hash";
import { redactUiText } from "../response-redaction";
import { scopeAllows, scopeIncludesSpan, type SessionScope } from "./scope";
import { type BoundSessionFile, type LineState, scanSessionLines, withSessionFile } from "./session-file";

export type SessionUsage = {
  uncached_input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cache_hit_rate: number | null;
};
export type SessionStatus = "running" | "completed" | "aborted" | "archived" | "unknown";

export type SessionNode = {
  session_id: string;
  parent_session_id: string | null;
  role: string | null;
  model: string | null;
  effort: string | null;
  status: SessionStatus;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  turns: number | null;
  tool_calls: number | null;
  encrypted_count: number | null;
  usage: SessionUsage;
  estimated_cost_usd: number | null;
  subtree?: { usage: SessionUsage; estimated_cost_usd: number | null };
  transcript_available: boolean | null;
};

type Note = (warning: string) => void;
type SessionStats = Omit<SessionNode, "session_id" | "parent_session_id" | "role" | "subtree">;
type Observation = { record: RolloutRecord; encrypted: boolean; digest?: string };
type Range = { first: string; last: string };
type Milestone = { fact: Observation; line: number; bytes: number };
type Overflow = {
  milestones: Milestone[];
  cost: number;
  activity: Range | null;
  lifecycle: Range | null;
  lifecycleGap: number;
  tools: Range | null;
  encrypted: Range | null;
  forgottenOrdinal: number;
};
type Cursor = {
  file: BoundSessionFile;
  headerDigest: string;
  lines: LineState;
  facts: Observation[];
  cost: number;
  incomplete: boolean;
  overflow: Overflow | null;
};
const stateBudget = 256 * 1024;
const milestoneBudget = 32 * 1024;
const accountingBudget = stateBudget - milestoneBudget;
const filesBudget = 64;
const cache = new Map<string, Cursor>();
const cacheBudget = 16 * 1024 * 1024;
let retainedBytes = 0;
const cursorBytes = ({ cost, lines, overflow }: Cursor) =>
  512 + cost + (overflow?.cost ?? 0) + (lines.pending?.byteLength ?? 0);
const starts = new Set(["task_started", "turn_started"]);
const finishes = new Set(["task_complete", "task_completed", "turn_completed", "turn_aborted"]);
const tools = new Set(["function_call", "custom_tool_call", "item_tool_call", "tool_call"]);
const textKeys = [
  "type",
  "turn_id",
  "model",
  "effort",
  "reasoning_effort",
  "thread_id",
  "request_id",
  "response_id",
  "event_id",
  "id",
  "call_id",
  "started_at",
  "completed_at",
  "timestamp",
] as const;
const counters = ["total_token_usage", "last_token_usage", "thread_token_usage", "usage"] as const;

/** Fixed numeric projection; archive and live data both pass through the same integer gate. */
export function safeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The cache hit fraction is derived once from validated input components. */
export function sessionUsage(value: unknown): SessionUsage {
  const usage = object(value);
  const uncached_input_tokens = safeCount(usage.uncached_input_tokens);
  const cached_input_tokens = safeCount(usage.cached_input_tokens);
  const input =
    safeCount(usage.input_tokens) ??
    (uncached_input_tokens !== null && cached_input_tokens !== null
      ? safeCount(uncached_input_tokens + cached_input_tokens)
      : null);
  const ratio = input && cached_input_tokens !== null ? cached_input_tokens / input : null;
  return {
    uncached_input_tokens,
    cached_input_tokens,
    output_tokens: safeCount(usage.output_tokens),
    total_tokens: safeCount(usage.total_tokens),
    cache_hit_rate: ratio !== null && ratio >= 0 && ratio <= 1 ? ratio : null,
  };
}

/** Redact the complete string before enforcing the displayed field budget. */
export function displayField(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const bytes = Buffer.from(redactUiText(value));
  let end = Math.min(bytes.length, 8192);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** Display undefined or unreliable fields as unknown. */
export function unknownStats(transcript_available: boolean | null): SessionStats {
  return {
    model: null,
    effort: null,
    status: "unknown",
    started_at: null,
    ended_at: null,
    duration_ms: null,
    turns: null,
    tool_calls: null,
    encrypted_count: null,
    usage: sessionUsage(null),
    estimated_cost_usd: null,
    transcript_available,
  };
}

/** Inspect within a fixed depth, treating encrypted values as opaque at their first occurrence. */
function encryptedValue(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") return false;
  if (depth > 64) throw new Error("Session record depth exceeded.");
  const obj = object(value);
  if (
    Object.hasOwn(obj, "encrypted_content") ||
    (typeof obj.type === "string" && /^encrypted(?:_|$)/i.test(obj.type))
  )
    return true;
  let encrypted = false;
  for (const item of Object.values(value)) if (encryptedValue(item, depth + 1)) encrypted = true;
  return encrypted;
}

function smallText(value: unknown) {
  return (typeof value === "string" && Buffer.byteLength(value) <= 1024) ||
    (typeof value === "number" && Number.isSafeInteger(value))
    ? value
    : null;
}

function counterFields(value: unknown) {
  const raw = object(value);
  const fields: Record<string, unknown> = {};
  // Keep the audit decoder's counter names and distinguish invalid scalars from absence.
  for (const key of tokenFields)
    if (Object.hasOwn(raw, key)) fields[key] = raw[key] == null ? null : (smallText(raw[key]) ?? false);
  return fields;
}

/** Retain only the fields audit accounting and display milestones actually consume. */
function observation(text: string): Observation | null {
  const raw = object(JSON.parse(text));
  const type = string(raw.type);
  if (!type) throw new Error("Invalid session record.");
  if (Buffer.byteLength(type) > 1024) return null;
  const source = object(raw.payload);
  const ts = timestamp(raw.timestamp ?? raw.ts ?? source.timestamp);
  const ordinal = safeCount(raw.ordinal);
  if (encryptedValue(raw))
    return { encrypted: true, record: { ts, type: "encrypted", ordinal, payload: {} } };
  const kind = string(source.type);
  const accounting =
    ["token_count", "token_usage_record", "turn_context", "session_meta"].includes(type) ||
    (type === "event_msg" &&
      (kind === "token_count" ||
        kind === "token_usage_record" ||
        kind === "thread_settings_applied" ||
        starts.has(kind ?? "") ||
        finishes.has(kind ?? "")));
  const tool = toolRecord(type, kind ?? "");
  if (!accounting && !tool) return null;
  const payload: Record<string, unknown> = {};
  for (const key of textKeys) {
    const value = smallText(source[key]);
    if (value !== null) payload[key] = value;
  }
  const turn = turnId(source);
  if (turn && Buffer.byteLength(turn) <= 1024) payload.turn_id = turn;
  for (const key of counters) if (source[key] != null) payload[key] = counterFields(source[key]);
  const info = object(source.info);
  if (source.info != null) {
    const selected: Record<string, unknown> = {};
    for (const key of counters) if (info[key] != null) selected[key] = counterFields(info[key]);
    payload.info = selected;
  }
  if (kind === "thread_settings_applied") {
    const settings = object(source.thread_settings);
    payload.thread_settings = Object.fromEntries(
      ["model", "effort", "reasoning_effort"].map((key) => [key, smallText(settings[key])]),
    );
  }
  return { encrypted: false, record: { type, ts, ordinal, payload } };
}

/** Evict all retained state for a path whose snapshot or session metadata changed. */
export function invalidateStatistics(path: string): void {
  const cursor = cache.get(path);
  if (cursor) retainedBytes -= cursorBytes(cursor);
  cache.delete(path);
}

function includeTime(range: Range | null, ts: string): Range {
  if (!range) return { first: ts, last: ts };
  if (ts < range.first) return { first: ts, last: range.last };
  if (ts > range.last) return { first: range.first, last: ts };
  return range;
}

function overlapsScope(scope: SessionScope, range: Range | null): boolean {
  if (!range) return false;
  const start = Math.max(scope.start, Date.parse(range.first));
  const end = Math.min(scope.end, Date.parse(range.last));
  return start <= end && !scope.excluded.some((window) => window.start <= start && window.end >= end);
}

function toolRecord(type: string, kind: string) {
  return tools.has(type) || (type === "response_item" && tools.has(kind));
}

function discardMilestone(overflow: Overflow, { fact: { record }, line }: Milestone) {
  if (record.ordinal !== null)
    overflow.forgottenOrdinal = Math.max(overflow.forgottenOrdinal, record.ordinal);
  if (record.ts) overflow.lifecycle = includeTime(overflow.lifecycle, record.ts);
  overflow.lifecycleGap = Math.max(overflow.lifecycleGap, line);
}

/** After losing accounting evidence, retain a bounded tail of independently checked lifecycle facts. */
function retainMilestone(overflow: Overflow, fact: Observation, line: number) {
  const { ts, type, payload, ordinal } = fact.record;
  const kind = string(payload.type) ?? "";
  if (type === "event_msg" && (starts.has(kind) || finishes.has(kind)) && ts) {
    if (ordinal !== null && ordinal <= overflow.forgottenOrdinal) {
      discardMilestone(overflow, { fact, line, bytes: 0 });
      return;
    }
    const record = {
      type,
      ts,
      ordinal,
      payload: { type: kind, turn_id: turnId(payload), completed_at: timestamp(payload.completed_at) },
    };
    const digest = ordinal === null ? undefined : sha256Hex(JSON.stringify(fact.record));
    const bytes = 512 + 2 * Buffer.byteLength(JSON.stringify(record));
    while (overflow.cost + bytes > milestoneBudget) {
      const oldest = overflow.milestones.shift()!;
      overflow.cost -= oldest.bytes;
      discardMilestone(overflow, oldest);
    }
    overflow.milestones.push({ fact: { record, encrypted: false, digest }, line, bytes });
    overflow.cost += bytes;
    return;
  }
  if (ordinal !== null) overflow.forgottenOrdinal = Math.max(overflow.forgottenOrdinal, ordinal);
  if (!ts) return;
  overflow.activity = includeTime(overflow.activity, ts);
  if (fact.encrypted) overflow.encrypted = includeTime(overflow.encrypted, ts);
  if (toolRecord(type, kind)) overflow.tools = includeTime(overflow.tools, ts);
}

/** Reuse state only for the attested header and physical file. A shorter file starts fresh. */
function update(file: BoundSessionFile, headerDigest: string): Cursor {
  const key = file.path;
  const previous = cache.get(key);
  const same =
    previous &&
    previous.headerDigest === headerDigest &&
    previous.file.dev === file.dev &&
    previous.file.ino === file.ino &&
    previous.file.chain.length === file.chain.length &&
    previous.file.chain.every(
      (dir, index) => dir.dev === file.chain[index].dev && dir.ino === file.chain[index].ino,
    );
  const unchanged =
    same &&
    file.size === previous.file.size &&
    file.mtime === previous.file.mtime &&
    file.ctime === previous.file.ctime;
  if (unchanged) {
    cache.delete(key);
    cache.set(key, previous);
    return previous;
  }
  const base = same && file.size > previous.file.size ? previous : undefined;
  const added: Observation[] = [];
  let cost = base?.cost ?? 0;
  let incomplete = base?.incomplete ?? false;
  let overflow = base?.overflow ? { ...base.overflow, milestones: base.overflow.milestones.slice() } : null;
  const offset = base?.lines.offset ?? 0;
  const lines = withSessionFile(file, (fd, size) =>
    scanSessionLines(
      fd,
      offset,
      size,
      base?.lines.line ?? 1,
      ({ text, line }) => {
        if (text === null) {
          incomplete = true;
          return;
        }
        if (!text.trim()) return;
        let fact: Observation | null;
        try {
          fact = observation(text);
        } catch {
          incomplete = true;
          return;
        }
        if (!fact) return;
        if (!overflow) {
          const bytes = 416 + 2 * Buffer.byteLength(JSON.stringify(fact));
          if (cost + bytes <= accountingBudget) {
            added.push(fact);
            cost += bytes;
            return;
          }
          overflow = {
            milestones: [],
            cost: 0,
            activity: null,
            lifecycle: null,
            lifecycleGap: 0,
            tools: null,
            encrypted: null,
            forgottenOrdinal: -1,
          };
        }
        retainMilestone(overflow, fact, line);
      },
      base?.lines,
    ),
  );
  const cursor = {
    file,
    headerDigest,
    lines,
    facts: added.length ? (base?.facts ?? []).concat(added) : (base?.facts ?? []),
    cost,
    incomplete,
    overflow,
  };
  invalidateStatistics(key);
  const needed = cursorBytes(cursor);
  while (cache.size >= filesBudget || retainedBytes + needed > cacheBudget) {
    const oldest = cache.keys().next().value!;
    invalidateStatistics(oldest);
  }
  cache.set(key, cursor);
  retainedBytes += needed;
  return cursor;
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
  captureCopies?: { primaryActive: boolean; mirrors: readonly Capture[] | null },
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
            active: isActiveCapture(mirror),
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
