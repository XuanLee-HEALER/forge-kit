import { object, string, timestamp, type RolloutObject } from "../../rollout/rollout-record";
import { redactArguments } from "../../shared/redact";
import type { MarkdownNode } from "../markdown/nodes";
import { redactUiText, redactUiValue } from "../../instance-registry/response-redaction";
import type { SessionLine } from "./session-file";
import { encryptedTranscriptType } from "./transcript-metadata";

const fieldLimit = 8 * 1024;
export const itemLimit = 24 * 1024;
const truncatedText = "[Record truncated]";
const encryptedText = "[Encrypted content omitted]";
const calls = new Set(["function_call", "custom_tool_call"]);
const outputs = new Set(["function_call_output", "custom_tool_call_output"]);
const starts = new Set(["task_started", "turn_started"]);
const failureKinds = new Set(["error", "task_failed", "turn_failed", "turn_aborted", "task_aborted"]);
const finishes = new Set(["task_complete", "task_completed", "turn_completed", ...failureKinds]);
const lifecycle = new Set([...starts, ...finishes, "session_meta", "warning"]);
const metadataTypes = new Set([
  ...calls,
  ...outputs,
  ...lifecycle,
  "event_msg",
  "response_item",
  "turn_context",
  "token_count",
  "token_usage_record",
  "encrypted",
  "encrypted_content",
  "user_message",
  "agent_message",
]);

export type RecordKind = "user_message" | "agent_message" | "tool_call" | "lifecycle" | "encrypted";
type StructuredKind = Exclude<RecordKind, "encrypted">;
export type TranscriptRecord = {
  line: number;
  ts: string | null;
  type: string;
  payload: unknown;
  ordinal: number | null;
  subtype: string;
  kind: RecordKind | null;
  encrypted: boolean;
  truncated: boolean;
  failed: boolean;
};

export type RawItem = {
  line: number;
  ts: string | null;
  type: string;
  payload: unknown;
  truncated: boolean;
};

export type StructuredItem = {
  line: number;
  ts: string | null;
  ordinal?: number;
  turn_index: number | null;
  kind: StructuredKind;
  truncated: boolean;
  reasoning_count?: number;
  text?: string;
  markdown?: MarkdownNode[];
  tool_name?: string;
  arguments?: unknown;
  output?: unknown;
  failed?: boolean;
};

/** Count the UTF-8 bytes used by the same JSON representation sent by the server. */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function normalizedKey(key: string): string {
  return key.replaceAll("-", "_").toLowerCase();
}

/** Decode complete nested JSON strings without interpreting ordinary transcript text as JSON. */
function embeddedJson(value: string): unknown {
  if (!/^\s*["\[{]/.test(value)) return;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Scan the bounded parsed record before redaction. Nothing from an encrypted record is projected. */
function inspection(root: unknown) {
  let encrypted = false;
  let tooDeep = false;
  const pending = [{ value: root, depth: 1 }];
  while (pending.length && (!encrypted || !tooDeep)) {
    const { value, depth } = pending.pop()!;
    if (depth > 64) tooDeep = true;
    if (typeof value === "string") {
      // Embedded labels in non-JSON tool text cannot carry a visible ciphertext value.
      if (/encrypted[-_]content["']?\s*[:=]/i.test(value)) encrypted = true;
      const decoded = embeddedJson(value);
      if (decoded !== undefined) pending.push({ value: decoded, depth: depth + 1 });
    } else if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, depth: depth + 1 });
    } else if (value !== null && typeof value === "object") {
      for (const [key, content] of Object.entries(value)) {
        if (
          normalizedKey(key) === "encrypted_content" ||
          (key === "type" && encryptedTranscriptType(content))
        ) {
          encrypted = true;
        } else {
          pending.push({ value: content, depth: depth + 1 });
        }
      }
    }
  }
  return { encrypted, tooDeep };
}

function message(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (!Array.isArray(data)) return;
  const parts = data.flatMap((item) => {
    if (typeof item === "string") return [item];
    const value = object(item);
    return typeof value.text === "string" &&
      [undefined, "text", "input_text", "output_text"].includes(value.type as string)
      ? [value.text]
      : [];
  });
  if (parts.length) return parts.join("\n");
}

function messageKind(payload: RolloutObject, subtype: string): RecordKind | null {
  if (subtype === "user_message" || subtype === "agent_message") return subtype;
  if (subtype === "message") {
    if (payload.role === "user") return "user_message";
    if (payload.role === "assistant") return "agent_message";
  }
  if (subtype === "item_completed") {
    const type = object(payload.item).type;
    if (type === "UserMessage") return "user_message";
    if (type === "AgentMessage") return "agent_message";
  }
  return null;
}

/** Derive only documented types and metadata. Unreadable lines never yield a body prefix. */
export function decodeTranscriptLine(row: SessionLine, oversized?: RolloutObject): TranscriptRecord | null {
  let raw: RolloutObject;
  if (row.oversized) {
    if (!oversized) return null;
    raw = oversized;
  } else {
    if (!row.text?.trim()) return null;
    try {
      raw = object(JSON.parse(row.text));
    } catch {
      return null;
    }
  }
  const type = string(raw.type) ?? (row.oversized ? "record_truncated" : null);
  if (!type) return null;
  const payload = object(raw.payload);
  const subtype = type === "response_item" || type === "event_msg" ? (string(payload.type) ?? type) : type;
  const { encrypted, tooDeep } = inspection(raw);
  const truncated = row.oversized || tooDeep;
  const kind = encrypted
    ? "encrypted"
    : (messageKind(payload, subtype) ??
      (calls.has(subtype) ? "tool_call" : lifecycle.has(subtype) || truncated ? "lifecycle" : null));
  return {
    line: row.line,
    ts: timestamp(raw.timestamp ?? raw.ts ?? payload.timestamp),
    type:
      encrypted && encryptedTranscriptType(type) && !metadataTypes.has(type)
        ? "encrypted"
        : truncated && !metadataTypes.has(type)
          ? "record_truncated"
          : type,
    subtype,
    payload: encrypted || truncated ? null : raw.payload,
    ordinal:
      typeof raw.ordinal === "number" && Number.isSafeInteger(raw.ordinal) && raw.ordinal >= 0
        ? raw.ordinal
        : null,
    kind,
    encrypted,
    truncated,
    failed: failureKinds.has(subtype),
  };
}

/** Test trusted turn openings in source order after the caller has verified task ownership. */
export function opensTurn(record: TranscriptRecord): boolean {
  return starts.has(record.subtype);
}

/** Recognize turn endings even when their payload is omitted as encrypted. */
export function closesTurn(record: TranscriptRecord): boolean {
  return finishes.has(record.subtype);
}

/** Pair only explicit call identities, with distinct function and custom tool namespaces. */
export function toolIdentity(record: TranscriptRecord): { id: string; call: boolean } | null {
  const call = calls.has(record.subtype);
  if (record.truncated || record.encrypted || (!call && !outputs.has(record.subtype))) return null;
  const payload = object(record.payload);
  const id = string(payload.call_id) ?? (call ? string(payload.id) : null);
  return id ? { id: (record.subtype.startsWith("custom") ? "custom:" : "function:") + id, call } : null;
}

function outputValue(payload: RolloutObject): unknown {
  return payload.output ?? payload.result ?? payload.content;
}

/** Infer failure only from status metadata or an explicit launcher exit code. */
function failed(payload: RolloutObject, output: unknown): boolean {
  if (
    payload.failed === true ||
    payload.is_error === true ||
    payload.success === false ||
    payload.error != null ||
    ["failed", "error", "failure", "errored"].includes(String(payload.status)) ||
    (typeof payload.exit_code === "number" && payload.exit_code !== 0) ||
    (typeof payload.exitCode === "number" && payload.exitCode !== 0)
  )
    return true;
  if (typeof output === "string") {
    if (/^\s*\{/.test(output)) {
      try {
        return failed(object(JSON.parse(output)), undefined);
      } catch {
        return false;
      }
    }
    // The launcher emits this header before any untrusted stdout/stderr.
    const exit =
      /^(?:Chunk ID:[^\n]*\r?\n)?(?:Wall time:[^\n]*\r?\n)?(?:Process exited with (?:code|status)|Exit code:)\s*(-?\d+)\b/i.exec(
        output,
      );
    return exit !== null && Number(exit[1]) !== 0;
  }
  return output !== undefined && failed(object(output), undefined);
}

/** Clip only already redacted strings; preserve a valid Unicode boundary and JSON byte limit. */
function clip(value: string, limit: number): string {
  if (jsonBytes(value) <= limit) return value;
  let low = 0;
  let high = Math.min(value.length, limit);
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    if (jsonBytes(value.slice(0, midpoint)) <= limit) low = midpoint;
    else high = midpoint - 1;
  }
  const last = value.charCodeAt(low - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? low - 1 : low);
}

function limitFields(value: unknown, truncated: () => void): unknown {
  if (typeof value === "string") {
    const clipped = clip(value, fieldLimit);
    if (clipped !== value) truncated();
    return clipped;
  }
  if (Array.isArray(value)) return value.map((item) => limitFields(item, truncated));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, content]) => {
      // Do not rename a potentially sensitive label during truncation.
      if (jsonBytes(key) > fieldLimit) {
        truncated();
        return ["[Field omitted]", truncatedText];
      }
      return [key, limitFields(content, truncated)];
    }),
  );
}

/** Mask complete credential arguments while preserving array structure and unchanged serialized fields. */
function maskArgumentArrays(value: unknown): unknown {
  if (typeof value === "string") {
    const parsed = embeddedJson(value);
    if (parsed === undefined) return value;
    const safe = maskArgumentArrays(parsed);
    return safe === parsed ? value : JSON.stringify(safe);
  }
  if (Array.isArray(value)) {
    const embedded = value.map((entry) => (typeof entry === "string" ? embeddedJson(entry) : undefined));
    // Keep every slot for split credentials and redact embedded JSON at its own argument boundaries.
    const masked = redactArguments(
      value.map((entry, index) => (typeof entry === "string" && embedded[index] === undefined ? entry : "")),
    );
    const safe = value.map((entry, index) => {
      if (masked[index] === "***") return "***";
      if (typeof entry !== "string") return maskArgumentArrays(entry);
      const parsed = embedded[index];
      if (parsed === undefined) return masked[index];
      const safeJson = maskArgumentArrays(parsed);
      return safeJson === parsed ? entry : JSON.stringify(safeJson);
    });
    return safe.some((entry, index) => entry !== value[index]) ? safe : value;
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value);
  const safe = entries.map(([key, entry]) => [key, maskArgumentArrays(entry)] as const);
  return safe.some(([, entry], index) => entry !== entries[index][1]) ? Object.fromEntries(safe) : value;
}

function redactTranscriptValue(value: unknown): unknown {
  return redactUiValue(maskArgumentArrays(value));
}

function toolField(value: unknown, truncated: () => void) {
  const safe = limitFields(redactTranscriptValue(value), truncated);
  if (safe === undefined || jsonBytes(safe) <= fieldLimit) return safe;
  truncated();
  return clip(JSON.stringify(safe), fieldLimit);
}

function rawType(type: string) {
  return clip(redactUiText(type), fieldLimit);
}

/** Preserve the redacted JSON payload and emit a fixed marker when the record exceeds its budget. */
export function rawItem(record: TranscriptRecord): RawItem {
  let itemTruncated = false;
  const item: RawItem = {
    line: record.line,
    ts: record.ts,
    type: rawType(record.type),
    payload: record.encrypted
      ? encryptedText
      : record.truncated
        ? truncatedText
        : limitFields(redactTranscriptValue(record.payload ?? null), () => {
            itemTruncated = true;
          }),
    truncated: record.truncated,
  };
  if (jsonBytes(redactUiValue(item)) > itemLimit) {
    item.payload = truncatedText;
    itemTruncated = true;
  }
  item.truncated ||= itemTruncated || item.type !== redactUiText(record.type);
  return item;
}

/** Project an already authorized source record together with its independently authorized output. */
export function structuredItem(
  record: TranscriptRecord,
  turn: number,
  response: TranscriptRecord | null,
  reasoningCount: number,
): StructuredItem | null {
  if (record.kind === null || record.kind === "encrypted") return null;
  const item: StructuredItem = {
    line: record.line,
    ts: record.ts,
    ...(record.ordinal === null ? {} : { ordinal: record.ordinal }),
    turn_index: turn || null,
    kind: record.kind,
    truncated: record.truncated,
  };
  const truncate = () => {
    item.truncated = true;
  };
  const text = (value: string) => limitFields(redactTranscriptValue(value), truncate) as string;
  const payload = object(record.payload);
  if (reasoningCount > 0 && (record.kind === "tool_call" || record.kind === "agent_message"))
    item.reasoning_count = reasoningCount;
  if (record.truncated) item.text = truncatedText;
  else if (record.kind === "tool_call") {
    const output = object(response?.payload);
    const rawOutput = outputValue(output) ?? outputValue(payload);
    item.tool_name = text(string(payload.name) ?? "Unknown tool");
    item.arguments = toolField(payload.arguments ?? payload.input, truncate);
    item.output = toolField(rawOutput, truncate);
    item.failed = failed(payload, undefined) || failed(output, rawOutput);
  } else if (record.kind === "user_message" || record.kind === "agent_message") {
    const source = object(payload.item);
    const body = message(payload.message ?? payload.content ?? payload.text ?? source.content ?? source.text);
    if (body === undefined) return null;
    item.text = text(body);
  } else {
    item.text = text(string(payload.message) ?? record.subtype);
  }
  if (jsonBytes(redactUiValue(item)) > itemLimit) {
    item.truncated = true;
    item.text = truncatedText;
    delete item.arguments;
    delete item.output;
  }
  return item;
}

/** Match across already display-safe values, including the rendered tool or Raw payload. */
export function matchesText(item: RawItem | StructuredItem, query: string | null): boolean {
  if (query === null) return true;
  function contains(value: unknown): boolean {
    if (typeof value === "string") return value.toLowerCase().includes(query!);
    if (value === null || typeof value !== "object") return String(value).toLowerCase().includes(query!);
    return Object.entries(value).some(
      ([key, content]) => key.toLowerCase().includes(query!) || contains(content),
    );
  }
  return contains(redactUiValue(item));
}
