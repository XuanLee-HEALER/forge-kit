import { localRexServer } from "./process";
import type { sourceCodexAncestry } from "./process-identity";
import { confirmTarget, object, safeBlockId, type SessionTarget } from "./session-target";

/** Resolve a locally authenticated source selector from an explicit inherited Rex block. */
export function sourceSelector(reply: Record<string, unknown> | null, block: string): string | null {
  const principal = object(reply?.principal);
  const selector = reply?.session_id;
  return safeBlockId(selector) &&
    reply?.block_id === block &&
    principal?.kind === "peer" &&
    principal.transport === "unix" &&
    principal.uid === process.getuid?.() &&
    (!process.env.REX_SESSION || process.env.REX_SESSION === selector)
    ? selector
    : null;
}

/** A detached terminal parent is admissible only for an independently confirmed direct Rex child. */
export function confirmedTerminalSource(
  ancestry: ReturnType<typeof sourceCodexAncestry>,
  block: string,
  selector: string,
  root: string,
  deadline: number,
): SessionTarget | null {
  if (ancestry.root || ancestry.daemon || !ancestry.terminalCandidate || !localRexServer()) return null;
  const target = { block, selector, identity: ancestry.terminalCandidate };
  return confirmTarget(target, root, deadline, { directChild: true }) ? target : null;
}
