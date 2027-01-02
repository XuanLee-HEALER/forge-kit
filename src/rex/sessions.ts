import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { CodexHookInput } from "../hook-protocol/hook-io";
import { atomicWriteFile } from "../shared/fs-safe";
import { loadWorkbenchConfig } from "../workbench/config";
import { isSessionId } from "./id";
import { privateDataDir, readPrivateFile, withPrivateLock } from "./private-data";
import { localRexServer, parseRexObject, runRex } from "./process";
import { type ProcessIdentity, sameProcess, sourceCodexAncestry } from "./process-identity";
import {
  chooseSessionTarget,
  collectProgramStatus,
  type ProgramStatusEvidence,
} from "./session-disambiguation";
import {
  availableTargets,
  confirmsForegroundPid,
  confirmTarget,
  daemonTargets,
  safeBlockId,
  type SessionTarget,
} from "./session-target";
import { confirmedTerminalSource, sourceSelector } from "./source-identity";

export interface SessionRecord {
  name: string;
  session_id: string;
  started_at: string;
  cwd: string;
  workbench_root: string;
  block_id?: string;
  process?: ProcessIdentity;
  automation_only?: true;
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
        !isSessionId(row.session_id) ||
        !isSessionId(row.name) ||
        typeof row.cwd !== "string" ||
        typeof row.workbench_root !== "string" ||
        typeof row.started_at !== "string" ||
        !Number.isFinite(Date.parse(row.started_at)) ||
        (row.block_id !== undefined && !safeBlockId(row.block_id)) ||
        (row.automation_only !== undefined && row.automation_only !== true) ||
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

/** Prepare status evidence from a private registry snapshot without holding the writer lock. */
function prepareStatusEvidence(
  candidates: SessionTarget[],
  path: string,
  sessionId: string,
  sessionStartMs: number,
  deadline: number,
): ProgramStatusEvidence[] | null {
  let rows: SessionRecord[];
  try {
    rows = decodeSessions(readPrivateFile(path));
  } catch {
    // The authoritative read under lock retains the original registry failure semantics.
    return null;
  }
  const available = availableTargets(candidates, rows, sessionId, deadline);
  if (!available || available.length < 2) return null;
  return collectProgramStatus(available, sessionStartMs, deadline);
}

/** Register or refresh a root Codex session. Existing names and timestamps are immutable. */
export function registerSession(workbenchRoot: string, input: CodexHookInput): SessionRecord | null {
  const sessionStartMs = Date.now();
  if (
    input.hook_event_name !== "SessionStart" ||
    !isSessionId(input.session_id) ||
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
  const ancestry = sourceCodexAncestry();
  const discoveryDeadline = Date.now() + 2500;
  const direct = block && ancestry.root ? { block, selector: block, identity: ancestry.root } : null;
  const selector =
    block && ancestry.terminalCandidate && localRexServer()
      ? sourceSelector(
          parseRexObject(runRex(["--autostart=false", "whoami", "--json"], discoveryDeadline - Date.now())),
          block,
        )
      : null;
  const terminal =
    block && selector ? confirmedTerminalSource(ancestry, block, selector, root, discoveryDeadline) : null;
  const candidates = ancestry.daemon ? daemonTargets(root, discoveryDeadline) : null;
  const directTarget = direct && confirmTarget(direct, null, discoveryDeadline) ? direct : terminal;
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
  const evidence =
    candidates && candidates.length >= 2 && input.source !== "compact"
      ? prepareStatusEvidence(candidates, path, sessionId, sessionStartMs, discoveryDeadline)
      : null;
  return withPrivateLock(join(dir, "sessions.lock"), () => {
    // Leave time for atomic registry publication within the existing one-second lock budget.
    const deadline = Date.now() + 950;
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
    let target = directTarget;
    if (ancestry.daemon) {
      const available = candidates && availableTargets(candidates, rows, sessionId, deadline);
      target = available?.length === 1 ? available[0] : null;
      if (available && available.length > 1 && evidence && Date.now() < deadline) {
        const historicalNames = new Set(
          rows
            .filter((row) => row.workbench_root === root && row.session_id !== sessionId)
            .map((row) => row.name),
        );
        target = chooseSessionTarget(available, evidence, sessionStartMs, slug, historicalNames);
      }
    }
    const targetRoot = ancestry.daemon || terminal ? root : null;
    const automation = terminal ? { directChild: true } : undefined;
    if (target && !confirmTarget(target, targetRoot, deadline, automation)) target = null;
    // A verified legacy resume may replace the restricted identity; incomplete refreshes retain the exclusion.
    const daemonResume =
      ancestry.daemon &&
      input.source === "resume" &&
      previous?.workbench_root === root &&
      previous.process &&
      target &&
      !sameProcess(previous.process, target.identity);
    const automationOnly =
      Boolean(target && terminal) ||
      (previous?.automation_only === true && !(target && direct) && !daemonResume);
    const record: SessionRecord = {
      name: previous?.name ?? prefix + String(max + 1).padStart(2, "0"),
      session_id: sessionId,
      started_at: previous?.started_at ?? date.toISOString(),
      cwd,
      workbench_root: root,
      ...(target && { block_id: target.block, process: target.identity }),
      ...(automationOnly && { automation_only: true as const }),
    };
    // A verified direct root SessionStart supersedes the block's previous delivery identity.
    if (target && !ancestry.daemon) {
      for (const other of rows) {
        if (other.session_id !== sessionId && other.block_id === target.block) delete other.process;
      }
    } else if (!ancestry.daemon && !ancestry.root && block) {
      const parentPid = process.ppid;
      const prior = rows.filter(
        (other) =>
          other.session_id !== sessionId &&
          other.block_id === block &&
          other.workbench_root === root &&
          other.process?.pid === parentPid,
      );
      if (prior.length && confirmsForegroundPid(block, parentPid, deadline) && process.ppid === parentPid) {
        for (const other of prior) delete other.process;
      }
    }
    if (previous) rows[rows.indexOf(previous)] = record;
    else rows.push(record);
    atomicWriteFile(path, rows.map((item) => JSON.stringify(item)).join("\n") + "\n", {
      mode: 0o600,
      fsync: true,
    });
    if (target && confirmTarget(target, targetRoot, deadline, automation))
      renameSessionBlock(target.block, terminal?.selector ?? target.block, record.name, deadline);
    return record;
  });
}

function renameSessionBlock(block: string, selector: string, name: string, deadline: number): void {
  if (!safeBlockId(block)) return;
  const list = () => {
    const object = parseRexObject(runRex(["-s", selector, "block", "list", "--json"], deadline - Date.now()));
    if (!Array.isArray(object?.blocks)) return null;
    const blocks = object.blocks as { block_id?: unknown; window_id?: unknown }[];
    const targets = blocks.filter((item) => item && item.block_id === block);
    if (targets.length !== 1) return null;
    const windowId = targets[0].window_id;
    return {
      windowId,
      singleton:
        safeBlockId(windowId) &&
        blocks.every(
          (item) => item && typeof item.window_id === "string" && typeof item.block_id === "string",
        ) &&
        blocks.filter((item) => item.window_id === windowId).length === 1,
    };
  };
  const before = list();
  if (
    !before ||
    runRex(["block", "rename", "-s", selector, block, name], deadline - Date.now()).status !== "ok"
  )
    return;
  if (!before.singleton) return;
  const after = list();
  if (after?.singleton && after.windowId === before.windowId)
    runRex(["window", "rename", "-s", selector, String(before.windowId), name], deadline - Date.now());
}
