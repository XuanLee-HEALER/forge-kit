import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { RefreshBudgetExceeded } from "../archive/refresh-budget";
import { sha256Hex } from "../../shared/hash";
import type { RolloutPrefixObserver } from "./rollout-prefixes";
import {
  cumulativeUsagePayload,
  object,
  string,
  timestamp,
  turnId,
  type RolloutRecord,
} from "./rollout-record";

const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const sessionUuid = new RegExp("^" + uuid + "$", "i");
const filenameUuid = new RegExp("(?:^|-|_)(" + uuid + ")\\.jsonl$", "i");

/** Accept Codex UUID text in its standard hyphenated form. */
export function isSessionUuid(value: string): boolean {
  return value.length === 36 && sessionUuid.test(value);
}

/** Return the session UUID encoded in a Codex filename without opening the rollout. */
export function rolloutFilenameSessionId(path: string): string | undefined {
  return filenameUuid.exec(basename(path))?.[1]?.toLowerCase();
}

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
type RolloutCursors = Map<string, RolloutCursor>;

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
function safeRoot(path: string) {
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

/** List eligible JSONL paths in lexical order and report unreadable or symlink entries. */
function filesIn(root: string, note: Note, inputs?: RolloutInputs) {
  const files: string[] = [];
  const pending = [root];
  while (pending.length) {
    inputs?.checkpoint();
    const dir = pending.pop()!;
    try {
      const stat = lstatSync(dir);
      inputs?.witness(dir, stat);
      if (!stat.isDirectory() || !(stat.mode & 0o444) || !(stat.mode & 0o111))
        throw new Error("Unreadable session directory");
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        inputs?.checkpoint();
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) note("Session directory or file symlink skipped");
        else if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile() && extname(path) === ".jsonl") files.push(path);
      }
    } catch (error) {
      if (error instanceof RolloutInputChanged || error instanceof RefreshBudgetExceeded) throw error;
      note("Session directory unreadable");
    }
  }
  return files.sort();
}

/** Stream eligible records from a regular, non-symlink file and honor a visitor stop. */
function recordsIn(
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

/** Decode capture metadata using current and historical session and subagent field names. */
export function sessionMeta(payload: Record<string, unknown>, path: string, ts: string | null) {
  const source = object(payload.source);
  const subagent = object(source.subagent);
  const spawn = object(subagent.thread_spawn);
  const threadSource = object(payload.thread_source);
  const parentRefs = [
    string(payload.parent_thread_id),
    string(spawn.parent_thread_id),
    string(subagent.parent_thread_id),
    string(source.parent_thread_id),
    string(threadSource.parent_thread_id),
  ].filter((ref): ref is string => ref !== null);
  // A spawned thread may share the parent's conversation UUID. It is not an alias for the child.
  const session = string(payload.session_id);
  return {
    id: string(payload.id) ?? string(payload.thread_id) ?? session,
    alias: session && parentRefs.includes(session) ? null : session,
    started: timestamp(payload.timestamp ?? payload.started_at) ?? ts,
    parent: parentRefs[0] ?? null,
    parentRefs,
    roles: [string(payload.agent_role), string(spawn.agent_role)],
    subagent:
      payload.source === "subagent" ||
      payload.thread_source === "subagent" ||
      Object.hasOwn(source, "subagent") ||
      Object.hasOwn(threadSource, "subagent"),
    path,
  };
}
export type SessionFile = ReturnType<typeof sessionMeta> & { active?: boolean };

/** Resolve the active and archive roots together, honoring the audit directory override. */
function rolloutDirectories() {
  const configured = process.env.FORGE_CODEX_SESSIONS_DIR?.trim();
  const codexHome = process.env.FORGE_CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim();
  const active = resolve(configured || join(codexHome || join(homedir(), ".codex"), "sessions"));
  return { active, paths: new Set([active, join(dirname(active), "archived_sessions")]) };
}

/** Inspect the first valid session metadata record without reading the rest of the rollout. */
function metadataIn(file: string, note: Note, inputs?: RolloutInputs, cursors?: RolloutCursors) {
  let meta: SessionFile | undefined;
  recordsIn(
    file,
    (record) => {
      if (record.type !== "session_meta") return;
      const parsed = sessionMeta(record.payload, file, record.ts);
      if (!parsed.id) return;
      meta = parsed;
      return false;
    },
    note,
    undefined,
    inputs,
    undefined,
    cursors,
    true,
  );
  return meta;
}

/** Inventory capture paths once. Refresh callers bind each regular path to its initial stat. */
export function inventoryRollouts(note: Note, inputs?: RolloutInputs) {
  const { active, paths } = rolloutDirectories();
  const files: { path: string; active: boolean; stat: Stats | null }[] = [];
  let activeMissing = false;
  for (const path of paths) {
    let root: string | null;
    try {
      root = safeRoot(path);
    } catch {
      note("Session directory is unreadable or has a symlink");
      continue;
    }
    if (!root) {
      inputs?.witness(path, null);
      if (path === active) activeMissing = true;
      continue;
    }
    for (const file of filesIn(root, note, inputs)) {
      const stat = inputs ? lstatSync(file) : null;
      inputs?.witness(file, stat);
      if (stat && !stat.isFile()) throw new RolloutInputChanged();
      files.push({ path: file, active: path === active, stat });
    }
  }
  return { files, activeMissing };
}

export type RolloutInventory = ReturnType<typeof inventoryRollouts>;

/** Index current and historical metadata. Refresh callers retain the input cursors for the body. */
export function indexRollouts(
  note: Note,
  inputs?: RolloutInputs,
  inventory = inventoryRollouts(note, inputs),
  cursors?: RolloutCursors,
) {
  const groups = new Map<string, SessionFile[]>();
  const physicalMeta = new Map<string, SessionFile | undefined>();
  for (const { path, active, stat } of inventory.files) {
    const key = stat && rolloutFileId(stat);
    const meta =
      key && physicalMeta.has(key) ? physicalMeta.get(key) : metadataIn(path, note, inputs, cursors);
    if (key) {
      physicalMeta.set(key, meta);
      if (!meta?.id) cursors?.delete(key);
    }
    if (!meta?.id) {
      note("Rollout metadata missing");
      continue;
    }
    const list = groups.get(meta.id) ?? [];
    list.push({ ...meta, path, active });
    groups.set(meta.id, list);
  }
  return { groups, activeMissing: inventory.activeMissing };
}

/** Bind a selected input set to the already-probed offsets and check the unread byte total. */
export function prepareRolloutReads(inventory: RolloutInventory, inputs: RolloutInputs) {
  const stats = new Map(inventory.files.map(({ path, stat }) => [path, stat!]));
  const cursors: RolloutCursors = new Map();
  return {
    cursors,
    select(files: SessionFile[]) {
      const selected = new Set<string>();
      let remaining = 0;
      for (const { path } of files) {
        inputs.checkpoint();
        const stat = stats.get(path)!;
        const id = rolloutFileId(stat);
        if (selected.has(id)) continue;
        selected.add(id);
        remaining += stat.size - (cursors.get(id)?.offset ?? 0);
      }
      for (const id of cursors.keys()) if (!selected.has(id)) cursors.delete(id);
      inputs.estimate(remaining);
    },
    id(path: string) {
      return rolloutFileId(stats.get(path)!);
    },
  };
}

/** Locate one session using filename UUIDs, with a metadata-only fallback for older filenames. */
export function findSessionFiles(sessionId: string) {
  return findAuditSessionFiles([sessionId]).get(sessionId) ?? [];
}

/** Locate a set of known sessions in one pass, preferring UUID matches before legacy metadata. */
export function findAuditSessionFiles(ids: readonly string[], inputs?: RolloutInputs) {
  const requested = new Map(ids.map((id) => [id.toLowerCase(), id]));
  const matches = new Map(ids.map((id) => [id, [] as SessionFile[]]));
  const named: string[] = [];
  const unnamed: string[] = [];
  const ignore = () => {};
  for (const path of rolloutDirectories().paths) {
    let root: string | null;
    try {
      root = safeRoot(path);
    } catch {
      continue;
    }
    if (!root) {
      inputs?.witness(path, null);
      continue;
    }
    for (const file of filesIn(root, ignore, inputs)) {
      const id = rolloutFilenameSessionId(file);
      if (id && requested.has(id)) named.push(file);
      else if (!id) unnamed.push(file);
    }
  }
  function add(files: string[], wanted: Map<string, string>) {
    for (const file of files) {
      const meta = metadataIn(file, ignore, inputs);
      if (!meta) continue;
      for (const id of new Set([meta.id, meta.alias])) {
        const match = id && wanted.get(id.toLowerCase());
        if (match) matches.get(match)!.push(meta);
      }
    }
  }
  add(named, requested);
  const fallback = new Map([...requested].filter(([, id]) => !matches.get(id)?.length));
  if (fallback.size) add(unnamed, fallback);
  return matches;
}

/** Identify unkeyed usage observations whose exporter slots collide across copies of a session. */
function usageSlot({ type, ts, ordinal, payload }: RolloutRecord) {
  const kind = type === "event_msg" ? string(payload.type) : type;
  if (kind !== "token_count" && kind !== "token_usage_record") return null;
  if (
    ordinal !== null ||
    !ts ||
    cumulativeUsagePayload(payload, kind === "token_usage_record") != null ||
    [payload.response_id, payload.request_id, payload.event_id, payload.id].some(string)
  )
    return null;
  return JSON.stringify([kind, ts, turnId(payload)]);
}

/** Compare record occurrences using type, timestamp and payload, independently of ordinal. */
const identityOf = (record: RolloutRecord) => JSON.stringify([record.type, record.ts, record.payload]);

/** Read captured rollout files and reconcile additional record occurrences without reusing an ordinal. */
export function mergedRecords(
  files: SessionFile[],
  note: Note,
  onEncrypted?: (count: number) => void,
  inputs?: RolloutInputs,
  prefixes?: RolloutPrefixObserver,
  prepared?: ReturnType<typeof prepareRolloutReads>,
) {
  const encryptedCounts = new Map<string, number>();
  const physicalCopies = new Map<string, RolloutRecord[]>();
  const copies = files.map((file) => {
    const key = prepared?.id(file.path);
    const prior = key === undefined ? undefined : physicalCopies.get(key);
    if (prior) return { active: file.active, records: prior };
    const records: RolloutRecord[] = [];
    const seen = new Map<number, RolloutRecord>();
    const skipped = new Map<string, number>();
    recordsIn(
      file.path,
      (record): undefined => {
        if (record.ordinal !== null) {
          const duplicate = seen.get(record.ordinal);
          if (duplicate) {
            if (identityOf(duplicate) !== identityOf(record))
              note("Conflicting records with one rollout ordinal");
            return;
          }
          seen.set(record.ordinal, record);
        }
        records.push(record);
      },
      note,
      onEncrypted
        ? (key) => {
            const count = (skipped.get(key) ?? 0) + 1;
            skipped.set(key, count);
            if (count > (encryptedCounts.get(key) ?? 0)) encryptedCounts.set(key, count);
          }
        : undefined,
      inputs,
      prefixes,
      prepared?.cursors,
    );
    if (key !== undefined) physicalCopies.set(key, records);
    return { active: file.active, records };
  });
  if (onEncrypted) onEncrypted([...encryptedCounts.values()].reduce((sum, count) => sum + count, 0));
  return mergeRolloutRecords(copies, note);
}

/** Reconcile records from attested copies of one session; prefer active copies for ambiguous anonymous slots. */
export function mergeRolloutRecords(captures: { active?: boolean; records: RolloutRecord[] }[], note: Note) {
  const copies = [...captures].sort((a, b) => b.records.length - a.records.length);
  const baseline = copies[0]?.records ?? [];
  if (copies.length <= 1) return baseline;
  note("Duplicate rollout files");
  const records: RolloutRecord[] = [];
  const identities = new Set<string>();
  const ordinals = new Map<number, string>();
  // Multiple captures can disagree about a legacy counter at the same instant.
  // Prefer the current capture for that slot. Keep keyed samples and distinct observations
  // available to the existing request, occurrence and ordinal reconciliation.
  const slotOwners = new Map<string, (typeof copies)[number]>();
  for (const copy of [...copies].sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))) {
    for (const record of copy.records) {
      const slot = usageSlot(record);
      if (slot && !slotOwners.has(slot)) slotOwners.set(slot, copy);
    }
  }
  for (const copy of copies) {
    const counts = new Map<string, number>();
    for (const record of copy.records) {
      const slot = usageSlot(record);
      if (slot && slotOwners.get(slot) !== copy) continue;
      const key = identityOf(record);
      const occurrence = (counts.get(key) ?? 0) + 1;
      counts.set(key, occurrence);
      const identity = key + "\n" + occurrence;
      if (identities.has(identity)) continue;
      if (record.ordinal !== null) {
        const first = ordinals.get(record.ordinal);
        if (first && first !== identity) {
          note("Conflicting records in duplicate rollout");
          continue;
        }
        ordinals.set(record.ordinal, identity);
      }
      identities.add(identity);
      records.push(record);
    }
  }
  return records.length === baseline.length && records.every((record, index) => record === baseline[index])
    ? baseline
    : records.sort((a, b) => {
        if (a.ordinal !== null && b.ordinal !== null) return a.ordinal - b.ordinal;
        return (a.ts ?? "").localeCompare(b.ts ?? "");
      });
}
