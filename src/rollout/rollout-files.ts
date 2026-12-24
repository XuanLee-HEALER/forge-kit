import { lstatSync, readdirSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { RefreshBudgetExceeded } from "./refresh-budget";
import type { RolloutPrefixObserver } from "./rollout-prefixes";
import {
  cumulativeUsagePayload,
  object,
  string,
  timestamp,
  turnId,
  type RolloutRecord,
} from "./rollout-record";

import {
  type Note,
  type RolloutInputs,
  RolloutInputChanged,
  rolloutFileId,
  type RolloutCursors,
  recordsIn,
  safeRoot,
} from "./rollout-record-reader";
export { type Note, type RolloutInputs, RolloutInputChanged, rolloutFileId } from "./rollout-record-reader";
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
