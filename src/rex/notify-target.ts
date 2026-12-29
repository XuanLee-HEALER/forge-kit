import { localRexServer, parseRexObject, runRex } from "./process";
import {
  notificationAncestry,
  notificationProcessSnapshot,
  sameNotificationAncestry,
} from "./process-identity";
import {
  type BlockRow,
  nonTerminalBlock,
  object,
  safeBlockId,
  terminalPid,
  validTerminalObservation,
} from "./session-target";

type Terminal = { foreground: number; child: number; loginChild: boolean };

function terminalObservation(reply: Record<string, unknown>, uid: number): Terminal | null {
  if (!validTerminalObservation(reply)) return null;
  const foreground = terminalPid(reply, "foreground");
  const child = terminalPid(reply, "child");
  if (!foreground || !child) return null;
  const foregroundDetails = object(reply.foreground);
  const childDetails = object(reply.child);
  const loginChild =
    child !== foreground && childDetails?.user_id === 0 && childDetails.path === "/usr/bin/login";
  if (foregroundDetails && foregroundDetails.user_id !== uid) return null;
  if (childDetails && childDetails.user_id !== uid && !loginChild) return null;
  if (
    (reply.foreground === null && reply.foreground_pid != null) ||
    (reply.child === null && reply.child_pid != null)
  )
    return null;
  return { foreground, child, loginChild };
}

/** Require a complete listing of unique block IDs from the explicit session. */
function blocks(listing: Record<string, unknown> | null): BlockRow[] | null {
  if (!Array.isArray(listing?.blocks)) return null;
  const seen = new Set<string>();
  const rows: BlockRow[] = [];
  for (const value of listing.blocks) {
    const row = object(value);
    if (!row || !safeBlockId(row.block_id) || seen.has(row.block_id)) return null;
    seen.add(row.block_id);
    rows.push({ ...row, block_id: row.block_id });
  }
  return rows;
}

/** Resolve only an explicitly selected, locally owned terminal with stable process ancestry. */
export function resolveNotifyTarget(): string | null {
  if (process.platform !== "darwin" || !localRexServer() || !process.getuid) return null;
  const deadline = Date.now() + 1000;
  const query = (args: string[]) =>
    parseRexObject(runRex(["--autostart=false", ...args], deadline - Date.now()));
  const block = process.env.REX_BLOCK;
  const explicitSession = process.env.REX_SESSION;
  if (
    (block !== undefined && !safeBlockId(block)) ||
    (explicitSession !== undefined && !safeBlockId(explicitSession)) ||
    (!block && !explicitSession)
  )
    return null;

  const uid = process.getuid();
  const identity = query(["whoami", "--json"]);
  const principal = object(identity?.principal);
  if (principal?.kind !== "peer" || principal.transport !== "unix" || principal.uid !== uid) return null;
  if (
    block &&
    (identity?.block_id !== block ||
      !safeBlockId(identity.session_id) ||
      (explicitSession && explicitSession !== identity.session_id))
  )
    return null;
  const session = explicitSession ?? identity?.session_id;
  if (!safeBlockId(session)) return null;

  const listing = block ? [{ block_id: block }] : blocks(query(["block", "list", "-s", session, "--json"]));
  if (!listing) return null;
  const before = notificationProcessSnapshot(deadline - Date.now());
  if (!before || Date.now() >= deadline) return null;
  const terminals: Terminal[] = [];
  for (const row of listing) {
    const inspected = query(["block", "inspect", "-s", session, row.block_id, "--json"]);
    if (!inspected || inspected.session_id !== session || object(inspected.block)?.block_id !== row.block_id)
      return null;
    if (!block && nonTerminalBlock(session, row, inspected)) continue;
    const reply = query(["block", "call", "-s", session, "-b", row.block_id, "process"]);
    if (!reply) return null;
    const terminal = terminalObservation(reply, uid);
    if (!terminal) return null;
    terminals.push(terminal);
  }

  const after = notificationProcessSnapshot(deadline - Date.now());
  if (!after || Date.now() >= deadline) return null;
  let proof: ReturnType<typeof notificationAncestry> = null;
  const excluded: Terminal[] = [];
  for (const { foreground, child, loginChild } of terminals) {
    const first = notificationAncestry(before, foreground, child, uid, loginChild);
    const second = notificationAncestry(after, foreground, child, uid, loginChild);
    if (!first && !second) {
      excluded.push({ foreground, child, loginChild });
      continue;
    }
    if (!first || !second || !sameNotificationAncestry(first, second) || proof) return null;
    proof = first;
  }
  if (
    !proof ||
    excluded.some(({ foreground, child }) => proof?.some(({ pid }) => pid === foreground || pid === child))
  )
    return null;
  return Date.now() < deadline ? `/dev/${proof[proof.length - 1].tty}` : null;
}
