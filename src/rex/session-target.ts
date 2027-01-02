import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { localWorkbenchDirectory } from "./paths";
import { parseRexObject, runRex } from "./process-cli";
import { type ProcessIdentity, terminalProcessSnapshot } from "./process-identity";

export interface SessionTarget {
  block: string;
  selector: string;
  identity: ProcessIdentity;
  label?: unknown;
}

export function safeBlockId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,199}$/.test(id);
}

export function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function terminalPid(reply: Record<string, unknown>, which: "child" | "foreground"): number | null {
  const direct = reply[which + "_pid"];
  const nested = object(reply[which])?.pid;
  if (direct !== undefined && nested !== undefined && direct !== nested) return null;
  const value = direct ?? nested;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : null;
}

function terminalProcess(selector: string, block: string, deadline: number, autostart = true) {
  return parseRexObject(
    runRex(
      [...(autostart ? [] : ["--autostart=false"]), "block", "call", "-s", selector, "-b", block, "process"],
      deadline - Date.now(),
    ),
  );
}

/** Revoke only when an explicit terminal observation confirms the expected foreground PID. */
export function confirmsForegroundPid(block: string, pid: number, deadline: number): boolean {
  const reply = terminalProcess(block, block, deadline);
  return Boolean(reply && terminalPid(reply, "foreground") === pid && Date.now() < deadline);
}

/** Return a canonical existing directory, allowing an explicit non-workbench directory to be excluded. */
function foregroundDirectory(reply: Record<string, unknown>): string | null {
  const value = object(reply.foreground)?.cwd;
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("\0")) return null;
  try {
    const cwd = realpathSync.native(value);
    return statSync(cwd).isDirectory() ? cwd : null;
  } catch {
    return null;
  }
}

/** Confirm that the selected terminal owns the same live foreground Codex process. */
export function confirmTarget(
  target: SessionTarget,
  root: string | null,
  deadline: number,
  automation?: { cwd?: string; directChild?: boolean },
): boolean {
  const reply = terminalProcess(target.selector, target.block, deadline, !automation);
  if (!reply || terminalPid(reply, "foreground") !== target.identity.pid) return false;
  if (
    automation &&
    (!validTerminalObservation(reply) ||
      reply.last_exit != null ||
      (automation.cwd && foregroundDirectory(reply) !== automation.cwd))
  )
    return false;
  if (root && localWorkbenchDirectory(object(reply.foreground)?.cwd)?.root !== root) return false;
  const child = terminalPid(reply, "child");
  return Boolean(
    child &&
      (!automation?.directChild || (child === target.identity.pid && reply.child !== null)) &&
      terminalProcessSnapshot(deadline - Date.now())?.contains(target.identity, child) &&
      Date.now() < deadline,
  );
}

export type BlockRow = Record<string, unknown> & { block_id: string };

function blockList(selector: string, deadline: number): BlockRow[] | null {
  const listing = parseRexObject(runRex(["-s", selector, "block", "list", "--json"], deadline - Date.now()));
  if (!Array.isArray(listing?.blocks)) return null;
  const ids = new Set<string>();
  const rows: BlockRow[] = [];
  for (const row of listing.blocks) {
    const block = object(row);
    if (!block || !safeBlockId(block.block_id) || ids.has(block.block_id)) return null;
    ids.add(block.block_id);
    rows.push({ ...block, block_id: block.block_id });
  }
  return rows;
}

function validProcessDetails(process: Record<string, unknown>): boolean {
  return (
    (!("user_id" in process) || Number.isSafeInteger(process.user_id)) &&
    ["user", "name", "path", "invoked_path", "argv0", "script", "cwd"].every(
      (key) => !(key in process) || typeof process[key] === "string",
    )
  );
}

function validAncestor(value: unknown): boolean {
  const process = object(value);
  return Boolean(
    process &&
      typeof process.pid === "number" &&
      Number.isSafeInteger(process.pid) &&
      process.pid > 0 &&
      Number.isSafeInteger(process.user_id) &&
      typeof process.name === "string" &&
      validProcessDetails(process),
  );
}

/** A terminal observation must have coherent known fields, even when no foreground exists. */
export function validTerminalObservation(reply: Record<string, unknown>): boolean {
  for (const which of ["child", "foreground"] as const) {
    const direct = reply[which + "_pid"];
    const nested = reply[which];
    if (direct != null && !(typeof direct === "number" && Number.isSafeInteger(direct) && direct > 1))
      return false;
    if (nested != null) {
      const process = object(nested);
      if (!process || !terminalPid(reply, which) || !validProcessDetails(process)) return false;
    }
  }
  if ("home" in reply && typeof reply.home !== "string") return false;
  if (reply.ancestors != null && (!Array.isArray(reply.ancestors) || !reply.ancestors.every(validAncestor)))
    return false;
  if (reply.last_exit != null) {
    const exit = object(reply.last_exit);
    if (!exit || !Number.isSafeInteger(exit.exit_code) || ("error" in exit && typeof exit.error !== "string"))
      return false;
  }
  return (
    ["child", "child_pid", "foreground", "foreground_pid"].some((key) => key in reply) || "last_exit" in reply
  );
}

/** An inspect response can exclude a block only when its matching API has no terminal process method. */
export function nonTerminalBlock(
  selector: string,
  row: BlockRow,
  inspected: Record<string, unknown>,
): boolean {
  const block = object(inspected.block);
  const methods = object(object(inspected.api)?.methods);
  if (inspected.session_id !== selector || block?.block_id !== row.block_id || !methods) return false;
  if (
    row.flavor === "com.superlogical.terminal.shell" ||
    block.flavor === "com.superlogical.terminal.shell" ||
    (row.flavor !== undefined && typeof row.flavor !== "string") ||
    (block.flavor !== undefined && typeof block.flavor !== "string") ||
    (row.flavor !== undefined && block.flavor !== undefined && row.flavor !== block.flavor)
  )
    return false;
  const entries = Object.entries(methods);
  return (
    entries.length > 0 &&
    !("process" in methods) &&
    entries.every(([name, definition]) => {
      const method = object(definition);
      return Boolean(
        name &&
          typeof method?.description === "string" &&
          object(method.input_schema) &&
          object(method.output_schema),
      );
    })
  );
}

/** Only the failing block may disappear from a complete repeated list of the same session. */
function disappearedBlock(before: BlockRow[], after: BlockRow[], block: string): boolean {
  return (
    after.length === before.length - 1 &&
    after.every(
      (row) =>
        row.block_id !== block &&
        isDeepStrictEqual(
          row,
          before.find((prior) => prior.block_id === row.block_id),
        ),
    )
  );
}

/** Enumerate each explicit local Rex session/block before the registry writer lock is acquired. */
export function daemonTargets(root: string, deadline: number): SessionTarget[] | null {
  const sessions = parseRexObject(runRex(["session", "list", "--json"], deadline - Date.now()));
  if (!Array.isArray(sessions?.sessions)) return null;
  const observations: { block: string; selector: string; label: unknown; reply: Record<string, unknown> }[] =
    [];
  const seenSessions = new Set<string>();
  const seenBlocks = new Set<string>();
  for (const session of sessions.sessions) {
    const selector = object(session)?.session_id;
    if (!safeBlockId(selector) || seenSessions.has(selector)) return null;
    seenSessions.add(selector);
    let listing = blockList(selector, deadline);
    if (!listing) return null;
    for (const row of listing) {
      if (seenBlocks.has(row.block_id)) return null;
      seenBlocks.add(row.block_id);
    }
    for (const row of listing) {
      const block = row.block_id;
      const result = runRex(["block", "call", "-s", selector, "-b", block, "process"], deadline - Date.now());
      if (result.status === "failed") {
        const inspection = runRex(
          ["block", "inspect", "-s", selector, block, "--json"],
          deadline - Date.now(),
        );
        const inspected = parseRexObject(inspection);
        if (inspected && nonTerminalBlock(selector, row, inspected)) continue;
        if (inspection.status === "no_cli" || inspection.status === "timeout") return null;
        const repeated = blockList(selector, deadline);
        if (!repeated || !disappearedBlock(listing, repeated, block)) return null;
        listing = repeated;
        continue;
      }
      const reply = parseRexObject(result);
      if (!reply || !validTerminalObservation(reply)) return null;
      observations.push({ block, selector, label: row.label, reply });
    }
  }
  const snapshot = terminalProcessSnapshot(deadline - Date.now());
  if (!snapshot) return null;
  const candidates: SessionTarget[] = [];
  for (const { block, selector, label, reply } of observations) {
    const foreground = terminalPid(reply, "foreground");
    if (!foreground) {
      if (reply.foreground == null && reply.foreground_pid == null) continue;
      return null;
    }
    const identity = snapshot.foregroundIdentity(foreground);
    if (identity === null) continue;
    const cwd = foregroundDirectory(reply);
    if (!cwd) return null;
    if (localWorkbenchDirectory(cwd)?.root !== root) continue;
    if (identity === "unknown") return null;
    const child = terminalPid(reply, "child");
    if (!child || !snapshot.contains(identity, child)) return null;
    candidates.push({ block, selector, identity, ...(label !== undefined && { label }) });
  }
  return Date.now() < deadline ? candidates : null;
}

/** Exclude dead targets and live registry occupants; unknown identity invalidates the entire set. */
export function availableTargets(
  targets: SessionTarget[],
  rows: { session_id: string; block_id?: string; process?: ProcessIdentity }[],
  sessionId: string,
  deadline: number,
): SessionTarget[] | null {
  const snapshot = terminalProcessSnapshot(deadline - Date.now());
  if (!snapshot || Date.now() >= deadline) return null;
  const available: SessionTarget[] = [];
  for (const target of targets) {
    const observed = snapshot.foregroundIdentity(target.identity.pid, target.identity);
    if (observed === "unknown") return null;
    if (!observed) continue;
    let occupied = false;
    for (const row of rows) {
      if (row.session_id === sessionId || row.block_id !== target.block || !row.process) continue;
      const occupant = snapshot.foregroundIdentity(row.process.pid, row.process);
      if (occupant === "unknown") return null;
      if (occupant) {
        occupied = true;
        break;
      }
    }
    if (!occupied) available.push(target);
  }
  return Date.now() < deadline ? available : null;
}

/** Return the sole available candidate without multi-pane inference. */
export function availableTarget(
  targets: SessionTarget[],
  rows: { session_id: string; block_id?: string; process?: ProcessIdentity }[],
  sessionId: string,
  deadline: number,
): SessionTarget | null {
  const available = availableTargets(targets, rows, sessionId, deadline);
  return available?.length === 1 ? available[0] : null;
}
