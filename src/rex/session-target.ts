import { realpathSync, statSync } from "node:fs";
import { localWorkbenchDirectory } from "./paths";
import { parseRexObject, runRex } from "./process-cli";
import { type ProcessIdentity, sameProcess, terminalProcessSnapshot } from "./process-identity";

export interface SessionTarget {
  block: string;
  selector: string;
  identity: ProcessIdentity;
}

type Snapshot = NonNullable<ReturnType<typeof terminalProcessSnapshot>>;

export function safeBlockId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,199}$/.test(id);
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function terminalPid(reply: Record<string, unknown>, which: "child" | "foreground"): number | null {
  const direct = reply[which + "_pid"];
  const nested = object(reply[which])?.pid;
  if (direct !== undefined && nested !== undefined && direct !== nested) return null;
  const value = direct ?? nested;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : null;
}

function terminalProcess(selector: string, block: string, deadline: number) {
  return parseRexObject(
    runRex(["block", "call", "-s", selector, "-b", block, "process"], deadline - Date.now()),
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
export function confirmTarget(target: SessionTarget, root: string | null, deadline: number): boolean {
  const reply = terminalProcess(target.selector, target.block, deadline);
  if (!reply || terminalPid(reply, "foreground") !== target.identity.pid) return false;
  if (root && localWorkbenchDirectory(object(reply.foreground)?.cwd)?.root !== root) return false;
  const child = terminalPid(reply, "child");
  return Boolean(
    child &&
      terminalProcessSnapshot(deadline - Date.now())?.contains(target.identity, child) &&
      Date.now() < deadline,
  );
}

/** Enumerate each explicit local Rex session/block before the registry writer lock is acquired. */
export function daemonTargets(root: string, deadline: number): SessionTarget[] | null {
  const sessions = parseRexObject(runRex(["session", "list", "--json"], deadline - Date.now()));
  if (!Array.isArray(sessions?.sessions)) return null;
  const observations: { block: string; selector: string; reply: Record<string, unknown> }[] = [];
  const seenSessions = new Set<string>();
  const seenBlocks = new Set<string>();
  for (const session of sessions.sessions) {
    const selector = object(session)?.session_id;
    if (!safeBlockId(selector) || seenSessions.has(selector)) return null;
    seenSessions.add(selector);
    const listing = parseRexObject(
      runRex(["-s", selector, "block", "list", "--json"], deadline - Date.now()),
    );
    if (!Array.isArray(listing?.blocks)) return null;
    for (const row of listing.blocks) {
      const block = object(row)?.block_id;
      if (!safeBlockId(block) || seenBlocks.has(block)) return null;
      seenBlocks.add(block);
      const reply = terminalProcess(selector, block, deadline);
      if (!reply) return null;
      observations.push({ block, selector, reply });
    }
  }
  const snapshot = terminalProcessSnapshot(deadline - Date.now());
  if (!snapshot) return null;
  const candidates: SessionTarget[] = [];
  for (const { block, selector, reply } of observations) {
    const foreground = terminalPid(reply, "foreground");
    if (!foreground) {
      if (reply.foreground === null && reply.foreground_pid == null) continue;
      return null;
    }
    const identity = snapshot.foregroundIdentity(foreground);
    if (!identity) continue;
    const cwd = foregroundDirectory(reply);
    if (!cwd) return null;
    if (localWorkbenchDirectory(cwd)?.root !== root) continue;
    const child = terminalPid(reply, "child");
    if (!child || !snapshot.contains(identity, child)) return null;
    candidates.push({ block, selector, identity });
  }
  return Date.now() < deadline ? candidates : null;
}

/** Exclude blocks occupied by another still-live registry session using a fresh bounded snapshot. */
export function availableTarget(
  targets: SessionTarget[],
  rows: { session_id: string; block_id?: string; process?: ProcessIdentity }[],
  sessionId: string,
  deadline: number,
): SessionTarget | null {
  const snapshot = terminalProcessSnapshot(deadline - Date.now());
  if (!snapshot) return null;
  const available = targets.filter(
    (target) =>
      sameLiveProcess(snapshot, target.identity) &&
      !rows.some(
        (row) =>
          row.session_id !== sessionId &&
          row.block_id === target.block &&
          row.process &&
          sameLiveProcess(snapshot, row.process),
      ),
  );
  return available.length === 1 ? available[0] : null;
}

function sameLiveProcess(snapshot: Snapshot, identity: ProcessIdentity): boolean {
  const observed = snapshot.foregroundIdentity(identity.pid);
  return observed !== null && sameProcess(observed, identity);
}
