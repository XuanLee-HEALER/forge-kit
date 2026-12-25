import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { CodexHookInput } from "../hook-protocol/hook-io";
import { atomicWriteFile } from "../shared/fs-safe";
import { loadWorkbenchConfig } from "../workbench/config";
import { privateDataDir, readPrivateFile, withPrivateLock } from "./private-data";
import { parseRexObject, runRex } from "./process";
import { type ProcessIdentity, rootCodexIdentity } from "./process-identity";

export interface SessionRecord {
  name: string;
  session_id: string;
  started_at: string;
  cwd: string;
  workbench_root: string;
  block_id?: string;
  process?: ProcessIdentity;
}

function safeId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(id);
}

function safeBlockId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,199}$/.test(id);
}

function decodeSessions(raw: string | null): SessionRecord[] {
  const ids = new Set<string>();
  const names = new Set<string>();
  return (raw ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as SessionRecord;
      if (
        !row ||
        !safeId(row.session_id) ||
        !safeId(row.name) ||
        typeof row.cwd !== "string" ||
        typeof row.workbench_root !== "string" ||
        typeof row.started_at !== "string" ||
        !Number.isFinite(Date.parse(row.started_at)) ||
        (row.block_id !== undefined && !safeBlockId(row.block_id)) ||
        (row.process !== undefined &&
          (!row.process ||
            !Number.isSafeInteger(row.process.pid) ||
            row.process.pid <= 1 ||
            typeof row.process.started !== "string" ||
            typeof row.process.tty !== "string")) ||
        ids.has(row.session_id) ||
        names.has(row.name)
      )
        throw new Error("Invalid Rex session registry");
      ids.add(row.session_id);
      names.add(row.name);
      return row;
    });
}

/** Read exactly the published session registry without creating data or acquiring a writer lock. */
export function readSessions(): SessionRecord[] {
  const dir = privateDataDir(false);
  return dir ? decodeSessions(readPrivateFile(join(dir, "sessions.jsonl"))) : [];
}

/** Register or refresh a root Codex session. Existing names and timestamps are immutable. */
export function registerSession(workbenchRoot: string, input: CodexHookInput): SessionRecord | null {
  if (
    input.hook_event_name !== "SessionStart" ||
    !safeId(input.session_id) ||
    input.agent_id !== undefined ||
    input.agent_type !== undefined
  )
    return null;
  const sessionId = input.session_id;
  const root = realpathSync.native(workbenchRoot);
  const cwd = realpathSync.native(input.cwd || root);
  const dir = privateDataDir(true)!;
  const path = join(dir, "sessions.jsonl");
  const block = safeBlockId(process.env.REX_BLOCK) ? process.env.REX_BLOCK : undefined;
  const identity = block ? rootCodexIdentity() : null;
  const date = new Date();
  const slug =
    loadWorkbenchConfig(root)
      .name.toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 120)
      .replace(/-+$/g, "") || "workbench";
  const day = String(date.getMonth() + 1).padStart(2, "0") + String(date.getDate()).padStart(2, "0");
  const prefix = slug + "-" + day + "-";
  const row = withPrivateLock(join(dir, "sessions.lock"), () => {
    const rows = decodeSessions(readPrivateFile(path));
    const previous = rows.find((record) => record.session_id === sessionId);
    let max = 0;
    for (const record of rows) {
      if (record.name.startsWith(prefix)) {
        const suffix = record.name.slice(prefix.length);
        if (/^[0-9]+$/.test(suffix)) max = Math.max(max, Number(suffix));
      }
    }
    if (!previous && !Number.isSafeInteger(max + 1)) throw new Error("Rex session numbering exhausted");
    const record: SessionRecord = {
      name: previous?.name ?? prefix + String(max + 1).padStart(2, "0"),
      session_id: sessionId,
      started_at: previous?.started_at ?? date.toISOString(),
      cwd,
      workbench_root: root,
      ...(block && { block_id: block }),
      ...(identity && { process: identity }),
    };
    // A subsequent root SessionStart supersedes the block's previous delivery identity,
    // even when the new hook could not read its process evidence.
    if (block) {
      for (const other of rows) {
        if (other.session_id !== sessionId && other.block_id === block) delete other.process;
      }
    }
    if (previous) rows[rows.indexOf(previous)] = record;
    else rows.push(record);
    atomicWriteFile(path, rows.map((item) => JSON.stringify(item)).join("\n") + "\n", {
      mode: 0o600,
      fsync: true,
    });
    return record;
  });
  if (block) renameSessionBlock(block, row.name);
  return row;
}

function renameSessionBlock(block: string, name: string): void {
  if (!safeBlockId(block)) return;
  const list = () => {
    const object = parseRexObject(runRex(["-s", block, "block", "list", "--json"], 1500));
    if (!Array.isArray(object?.blocks)) return null;
    const blocks = object.blocks as { block_id?: unknown; window_id?: unknown }[];
    const targets = blocks.filter((item) => item && item.block_id === block);
    if (targets.length !== 1) return null;
    const windowId = targets[0].window_id;
    return {
      windowId,
      singleton:
        typeof windowId === "string" &&
        windowId.length > 0 &&
        blocks.every(
          (item) => item && typeof item.window_id === "string" && typeof item.block_id === "string",
        ) &&
        blocks.filter((item) => item.window_id === windowId).length === 1,
    };
  };
  const before = list();
  if (!before || runRex(["block", "rename", "-s", block, block, name], 1500).status !== "ok") return;
  if (!before.singleton) return;
  const after = list();
  if (after?.singleton && after.windowId === before.windowId)
    runRex(["window", "rename", "-s", block, name], 1500);
}
