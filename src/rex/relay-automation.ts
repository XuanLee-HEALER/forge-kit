import { parseRexObject } from "./process-cli";
import { automationSource, blockRows, queryRex, sameWorkbench } from "./automation-context";
import { relayReceipt, type RelayReceipt, safeTaskId } from "./automation-receipts";
import { withRelayOperation } from "./relay-operations";
import { confirmTarget, safeBlockId } from "./session-target";
import { readSessions } from "./sessions";

export type RelayOptions = { layout?: "split" | "tab"; focus?: boolean };

/** Consume one current relay sequence and prove that the new pane registered a live Codex session. */
export function spawnRelay(
  root: string,
  task: string,
  current: (expected?: number) => number | null,
  options: RelayOptions,
  expected?: number,
): RelayReceipt {
  let seq: number | null = null;
  let block: string | null = null;
  let uncertain = false;
  try {
    if (!safeTaskId(task) || !(seq = current(expected)))
      return relayReceipt(task, expected ?? null, "skipped", "No valid relay witness", null, "ledger");
    return withRelayOperation(root, task, seq, (prior, save) => {
      if (prior && prior.phase !== "retryable")
        return relayReceipt(
          task,
          seq,
          "skipped",
          prior.phase === "spawned" ? "Relay already spawned" : "Relay result uncertain",
          prior.block_id,
          prior.phase === "spawned" ? "existing" : "unknown",
        );
      const deadline = Date.now() + 4000;
      const context = automationSource(root, deadline);
      if (!("source" in context)) return relayReceipt(task, seq, context.status, context.detail);
      const source = context.source;
      const registry = readSessions();
      const registered = new Set(registry.map((row) => row.session_id));
      const registeredBlocks = new Set(registry.map((row) => row.block_id));
      const initialBlocks = new Set(source.rows.map((row) => row.block_id));
      const codex = Bun.which("codex");
      if (!codex) return relayReceipt(task, seq, "unavailable", "Codex CLI unavailable");
      if (current(seq!) !== seq) return relayReceipt(task, seq, "skipped", "Relay changed", null, "ledger");
      const layout = options.layout ?? "split";
      const args = [
        "-s",
        source.selector,
        ...(layout === "split" ? ["split", "--block", source.block] : ["window", "new"]),
        "--focus=" + Boolean(options.focus),
        "--shell=none",
        "--cwd",
        root,
        "--json",
        "--",
        codex,
        "--no-daemon",
        "--cd",
        root,
        "$ready " + task,
      ];
      save("uncertain", null);
      uncertain = true;
      const result = queryRex(args, Date.now() + 5000);
      if (result.status === "no_cli") {
        save("retryable", null);
        uncertain = false;
        return relayReceipt(task, seq, "unavailable", "Rex CLI unavailable");
      }
      const created = parseRexObject(result);
      if (
        !created ||
        !Array.isArray(created.block_ids) ||
        created.block_ids.length !== 1 ||
        !safeBlockId(created.block_ids[0]) ||
        initialBlocks.has(created.block_ids[0]) ||
        registeredBlocks.has(created.block_ids[0]) ||
        !Number.isSafeInteger(created.revision) ||
        (layout === "split"
          ? created.anchor_id !== source.block ||
            !Array.isArray(created.split_ids) ||
            !created.split_ids.length ||
            !created.split_ids.every(safeBlockId)
          : !safeBlockId(created.window_id))
      )
        return relayReceipt(
          task,
          seq,
          "failed",
          result.status === "timeout" ? "Creation timed out" : "Creation result could not be confirmed",
          null,
          "unknown",
        );
      block = created.block_ids[0];
      save("uncertain", block);
      const readyDeadline = Date.now() + 15000;
      while (Date.now() < readyDeadline) {
        const matches = readSessions().filter((row) => row.block_id === block);
        if (matches.length === 1) {
          const row = matches[0];
          const listing = blockRows(source.selector, readyDeadline);
          const active = listing?.find((item) => item.block_id === block);
          const original = listing?.find((item) => item.block_id === source.block);
          const window = layout === "tab" ? created.window_id : original?.window_id;
          const inspected = safeBlockId(window)
            ? parseRexObject(
                queryRex(["-s", source.selector, "window", "inspect", window, "--json"], readyDeadline),
              )
            : null;
          if (
            !registered.has(row.session_id) &&
            row.session_id !== source.sessionId &&
            row.process &&
            sameWorkbench(row, root) &&
            row.cwd === root &&
            active &&
            original &&
            safeBlockId(window) &&
            active.window_id === window &&
            (layout === "split" || original.window_id !== window) &&
            inspected?.session_id === source.selector &&
            inspected.window_id === window &&
            confirmTarget(
              { block: block!, selector: source.selector, identity: row.process },
              root,
              readyDeadline,
              { cwd: root },
            )
          ) {
            save("spawned", block);
            return relayReceipt(task, seq, "spawned", "Relay session ready", block, "existing");
          }
        }
        Bun.sleepSync(100);
      }
      return relayReceipt(task, seq, "failed", "New session readiness timed out", block, "unknown");
    });
  } catch (error) {
    const detail =
      error instanceof Error && error.message === "Rex data lock unavailable"
        ? "Relay operation lock unavailable"
        : "Relay operation could not be verified";
    return relayReceipt(
      task,
      seq ?? expected ?? null,
      "failed",
      detail,
      block,
      uncertain || seq !== null ? "unknown" : "ledger",
    );
  }
}

export function relaySucceeded(receipt: RelayReceipt): boolean {
  return (
    receipt.status === "spawned" ||
    (receipt.status === "skipped" && receipt.guidance.startsWith("Relay already spawned."))
  );
}
