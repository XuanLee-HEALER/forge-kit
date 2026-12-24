import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { RefreshBudgetExceeded } from "./refresh-budget";
import { sha256Hex } from "../shared/hash";
import type { RolloutPrefixObserver } from "./rollout-prefixes";
import { object, string, timestamp, type RolloutRecord } from "./rollout-record";

export type Note = (message: string) => void;

/** Bound refresh reads and bind each visited input to a filesystem witness. */
export type RolloutInputs = {
  checkpoint(): void;
  witness(path: string, entry: Stats | null): void;
  readSize(limit: number): number;
  consume(bytes: number): void;
  estimate(bytes: number): void;
};

export class RolloutInputChanged extends Error {}

/** Identify copies by physical file so hard links share one refresh read. */
export function rolloutFileId(stat: Stats) {
  return `${stat.dev}:${stat.ino}`;
}

type RolloutCursor = { chunks: Buffer[]; offset: number };
export type RolloutCursors = Map<string, RolloutCursor>;

const relevant = new Set([
  "session_meta",
  "event_msg",
  "turn_context",
  "response_item",
  "token_usage_record",
  "token_count",
  "custom_tool_call",
  "custom_tool_call_output",
  "function_call",
  "function_call_output",
]);
const eventKinds = new Set([
  "task_started",
  "task_complete",
  "task_completed",
  "turn_started",
  "turn_completed",
  "turn_aborted",
  "token_count",
  "token_usage_record",
  "agent_message",
  "user_message",
  "item_completed",
  "thread_settings_applied",
]);
const responseKinds = new Set([
  "message",
  "custom_tool_call",
  "custom_tool_call_output",
  "function_call",
  "function_call_output",
]);
/** Resolve the chosen directory without accepting symlink components. A missing component returns null. */
export function safeRoot(path: string) {
  const absolute = resolve(path);
  // macOS exposes these system-owned directory aliases to local CLI users and fixtures.
  const canonical =
    process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/.test(absolute)
      ? "/private" + absolute
      : absolute;
  let segmentPath: string = sep;
  for (const segment of canonical.split(sep).filter(Boolean)) {
    segmentPath = join(segmentPath, segment);
    const stat = lstatSync(segmentPath, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory() || !(stat.mode & 0o111) || (segmentPath === canonical && !(stat.mode & 0o444)))
      throw new Error("Unreadable session directory");
  }
  return canonical;
}

/** Stream eligible records from a regular, non-symlink file and honor a visitor stop. */
export function recordsIn(
  path: string,
  visit: (record: RolloutRecord) => false | undefined,
  note: Note,
  onEncrypted?: (key: string) => void,
  inputs?: RolloutInputs,
  prefixes?: RolloutPrefixObserver,
  cursors?: RolloutCursors,
  probing = false,
) {
  let invalid = 0;
  const decode = new TextDecoder("utf-8", { fatal: true });
  /** Mark a discontinuity so consumers can break a cumulative counter sequence at a malformed record. */
  const gap = () => visit({ type: "rollout_gap", ts: null, ordinal: null, payload: {} });
  /** Dispatch one complete line, recording malformed gaps and counting encrypted records. */
  function line(bytes: Buffer) {
    let raw: ReturnType<typeof object>;
    try {
      const text = decode.decode(bytes);
      if (!text.trim()) return;
      raw = object(JSON.parse(text));
    } catch {
      invalid++;
      gap();
      return;
    }
    const type = string(raw.type);
    if (!type) {
      invalid++;
      gap();
      return;
    }
    const payload = object(raw.payload);
    if (type === "encrypted" || payload.encrypted_content) {
      if (onEncrypted) onEncrypted(sha256Hex(JSON.stringify([type, raw.timestamp ?? raw.ts, payload])));
      return;
    }
    if (!relevant.has(type)) return;
    if (type === "event_msg" && !eventKinds.has(string(payload.type) ?? "")) return;
    if (
      type === "event_msg" &&
      payload.type === "item_completed" &&
      !["UserMessage", "AgentMessage"].includes(string(object(payload.item).type) ?? "")
    )
      return;
    if (type === "response_item" && !responseKinds.has(string(payload.type) ?? "")) return;
    return visit({
      type,
      payload,
      ts: timestamp(raw.timestamp ?? raw.ts ?? payload.timestamp),
      ordinal:
        typeof raw.ordinal === "number" && Number.isSafeInteger(raw.ordinal) && raw.ordinal >= 0
          ? raw.ordinal
          : null,
    });
  }

  try {
    if (!safeRoot(dirname(path))) throw new Error("Missing rollout parent");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !(stat.mode & 0o444)) throw new Error("Unreadable rollout");
      inputs?.witness(path, stat);
      const key = rolloutFileId(stat);
      const cursor = cursors?.get(key) ?? { chunks: [], offset: 0 };
      if (probing) cursors?.set(key, cursor);
      else cursors?.delete(key);
      const prefix = prefixes?.file(stat);
      const chunk = Buffer.allocUnsafe(probing && cursors ? 4096 : 64 * 1024);
      const parts: Buffer[] = [];
      let index = 0;
      while (index < cursor.chunks.length || !inputs || cursor.offset < stat.size) {
        inputs?.checkpoint();
        let bytes = cursor.chunks[index++];
        if (!bytes) {
          const limit = inputs?.readSize(Math.min(stat.size - cursor.offset, chunk.length)) ?? chunk.length;
          const count = readSync(fd, chunk, 0, limit, cursor.offset);
          if (!count) {
            if (inputs) throw new RolloutInputChanged();
            break;
          }
          inputs?.consume(count);
          cursor.offset += count;
          bytes = chunk.subarray(0, count);
          if (probing && cursors) cursor.chunks.push(Buffer.from(bytes));
        }
        prefix?.update(bytes);
        let offset = 0;
        while (offset < bytes.length) {
          const newline = bytes.indexOf(10, offset);
          if (newline < 0) {
            parts.push(Buffer.from(bytes.subarray(offset)));
            break;
          }
          const tail = bytes.subarray(offset, newline);
          const complete = parts.length ? Buffer.concat([...parts, tail]) : tail;
          parts.length = 0;
          if (line(complete) === false) return;
          offset = newline + 1;
        }
      }
      if (parts.length) line(Buffer.concat(parts));
      prefix?.finish();
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof RolloutInputChanged || error instanceof RefreshBudgetExceeded) throw error;
    prefixes?.unreadable();
    note("Rollout file unreadable");
  } finally {
    if (invalid) note(`Rollout skipped ${invalid} invalid JSONL or UTF-8 line(s)`);
  }
}
