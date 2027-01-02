import type { Ledger } from "../../ledger/store";
import { currentRelay } from "../../ledger/relay/relay-projection";
import { currentHandoff } from "../../ledger/release-checks/release-inspection";
import { automationRoot } from "../../rex/automation-context";
import { handoffReceipt, relayReceipt } from "../../rex/automation-receipts";
import { dispatchHandoff } from "../../rex/handoff-automation";
import { type RelayOptions, spawnRelay } from "../../rex/relay-automation";
import { withLedger } from "./command-context";

export { automationRoot, relayReceipt, handoffReceipt };
export { relaySucceeded } from "../../rex/relay-automation";

/** Bind the shared Rex consumer to the ledger's current relay witness, optionally pinning the commit. */
export function consumeRelay(
  ledger: Ledger,
  root: string,
  task: string,
  options: RelayOptions,
  seq?: number,
) {
  return spawnRelay(
    root,
    task,
    (expected) =>
      automationRoot() === root && ledger.workbenchRoot === root
        ? currentRelay(ledger, task, expected)
        : null,
    options,
    seq,
  );
}

/** Bind the consumer to the original handoff witness, never to a fresh Git inspection. */
export function consumeHandoff(
  ledger: Ledger,
  root: string,
  task: string,
  to: string,
  note?: string,
  tip?: string,
) {
  const current = () => {
    try {
      if (automationRoot() !== root || ledger.workbenchRoot !== root) return null;
      return ledger.db.transaction(() => currentHandoff(ledger, task)).deferred();
    } catch {
      return null;
    }
  };
  return dispatchHandoff(root, task, current, to, note, tip);
}

export async function independentRelay(task: string, options: RelayOptions) {
  try {
    const root = automationRoot();
    return await withLedger((ledger) => consumeRelay(ledger, root, task, options), true);
  } catch {
    return relayReceipt(task, null, "failed", "Current relay witness could not be read", null, "ledger");
  }
}

export async function independentHandoff(task: string, to: string, note?: string) {
  try {
    const root = automationRoot();
    return await withLedger((ledger) => consumeHandoff(ledger, root, task, to, note), true);
  } catch {
    return handoffReceipt("failed", "Current handoff witness could not be read");
  }
}
