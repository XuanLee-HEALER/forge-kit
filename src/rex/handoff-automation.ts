import { isDeepStrictEqual } from "node:util";
import { automationSource, blockRows, queryRex, sameWorkbench } from "./automation-context";
import { handoffReceipt, type HandoffReceipt } from "./automation-receipts";
import { forbiddenPayload, handoffPayload, type HandoffWitness } from "./handoff-payload";
import { parseRexObject } from "./process-cli";
import { localRexServer } from "./process";
import { confirmTarget, object, safeBlockId } from "./session-target";
import { readSessions, type SessionRecord } from "./sessions";

function matches(target: string): SessionRecord[] {
  return readSessions().filter((row) => [row.name, row.session_id, row.block_id].includes(target));
}

/** Resolve and confirm the exact registered target before each terminal input. */
function liveTarget(target: string, expected: SessionRecord, root: string, deadline: number): string | null {
  const found = matches(target);
  if (
    found.length !== 1 ||
    !isDeepStrictEqual(found[0], expected) ||
    !expected.process ||
    !safeBlockId(expected.block_id) ||
    !sameWorkbench(expected, root)
  )
    return null;
  const block = expected.block_id;
  const inspection = parseRexObject(queryRex(["-s", block, "block", "inspect", block, "--json"], deadline));
  const selector = inspection?.session_id;
  if (!safeBlockId(selector) || object(inspection?.block)?.block_id !== block) return null;
  const listing = blockRows(selector, deadline);
  if (!("rows" in listing) || !listing.rows.some((row) => row.block_id === block)) return null;
  return confirmTarget({ block, selector, identity: expected.process }, root, deadline, {}) ? selector : null;
}

/** Submit one pinned handoff to a unique live target; an uncertain partial input is never retried. */
export function dispatchHandoff(
  root: string,
  task: string,
  current: () => HandoffWitness | null,
  target: string,
  note?: string,
  expected?: string,
): HandoffReceipt {
  let uncertain = false;
  let safeTarget: string | null = null;
  try {
    if (forbiddenPayload(task) || forbiddenPayload(target) || (note !== undefined && forbiddenPayload(note)))
      return handoffReceipt("denied", "Unsafe handoff data");
    const witness = current();
    if (!witness || (expected !== undefined && expected !== witness.ledger_tip))
      return handoffReceipt("failed", "No current handoff witness");
    const payload = handoffPayload(witness, note);
    if (!payload) return handoffReceipt("denied", "Unsafe handoff data");
    if (!safeBlockId(process.env.REX_BLOCK) || !localRexServer() || !Bun.which("rex"))
      return handoffReceipt("unavailable", "Local Rex CLI or block unavailable");
    const found = matches(target);
    if (found.length > 1) return handoffReceipt("ambiguous", "Multiple registered target sessions");
    if (!found.length) return handoffReceipt("unreachable", "Target session not registered");
    const record = found[0];
    if (!sameWorkbench(record, root) || record.block_id === process.env.REX_BLOCK)
      return handoffReceipt("denied", "Target is outside this workbench or is the source block");
    const source = automationSource(root, Date.now() + 4000);
    if (!("source" in source)) return handoffReceipt(source.status, source.detail);
    if (record.session_id === source.source.sessionId || record.block_id === source.source.block)
      return handoffReceipt("denied", "Target is the source session");
    safeTarget = record.session_id;
    const witnessCurrent = () => {
      const fresh = current();
      return (
        fresh && fresh.ledger_tip === witness.ledger_tip && isDeepStrictEqual(fresh.items, witness.items)
      );
    };
    if (!witnessCurrent()) return handoffReceipt("failed", "Current handoff witness changed", safeTarget);
    const selector = liveTarget(target, record, root, Date.now() + 4000);
    if (!selector) return handoffReceipt("unreachable", "Target could not be confirmed", safeTarget);
    uncertain = true;
    if (
      queryRex(["-s", selector, "send", "--block", record.block_id!, "--", payload], Date.now() + 2000)
        .status !== "ok"
    )
      return handoffReceipt("failed", "Handoff text submission failed", safeTarget, uncertain);
    if (!witnessCurrent() || liveTarget(target, record, root, Date.now() + 4000) !== selector)
      return handoffReceipt("failed", "Target or witness changed before submission", safeTarget, uncertain);
    if (
      queryRex(["-s", selector, "send-key", "--block", record.block_id!, "--", "enter"], Date.now() + 2000)
        .status !== "ok"
    )
      return handoffReceipt("failed", "Handoff submit key failed", safeTarget, uncertain);
    return handoffReceipt("dispatched", "Handoff submitted", safeTarget);
  } catch {
    return handoffReceipt("failed", "Handoff operation could not be verified", safeTarget, uncertain);
  }
}
