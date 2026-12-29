import { object, string, timestamp, turnId, type RolloutRecord } from "../../rollout/rollout-record";
import { tokenFields } from "../../ledger/cost-facts/usage";
import { sha256Hex } from "../../shared/hash";
import { type BoundSessionFile, type LineState, scanSessionLines, withSessionFile } from "./session-file";

import { safeCount } from "./statistics-fields";
export type Observation = { record: RolloutRecord; encrypted: boolean; digest?: string };
export type Range = { first: string; last: string };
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
export type Cursor = {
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
export const starts = new Set(["task_started", "turn_started"]);
export const finishes = new Set(["task_complete", "task_completed", "turn_completed", "turn_aborted"]);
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
export function toolRecord(type: string, kind: string) {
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
export function update(file: BoundSessionFile, headerDigest: string): Cursor {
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
