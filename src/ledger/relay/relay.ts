import { redactSecrets } from "../../shared/redact";
import { currentTaskCheckout } from "../task-checkout/checkout";
import { lifecycleSession } from "../base/session";
import { getSpecState } from "../spec/spec-state";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import type { TaskReadAccess } from "../base/types";
import { publishRelayCard } from "./relay-card";

import { relayEventType, relayRows, type RelaySnapshot } from "./relay-projection";

type RelayInput = {
  summary: string;
  next: string;
  completed?: string[];
  remaining?: string[];
  risk?: string[];
};

/** Append one relay and publish the matching card, or leave the prior relay visible on failure. */
export function recordRelay(ledger: TaskReadAccess, taskId: string, options: RelayInput) {
  const summary = options.summary?.trim();
  const next = options.next?.trim();
  if (!summary) throw new Error("--summary must not be empty");
  if (!next) throw new Error("--next must not be empty");
  if (ledger.db.inTransaction) throw new Error("Session Relay requires its own transaction");
  let undo: (() => void) | undefined;
  try {
    return withImmediateTx(
      ledger.db,
      () => {
        const task = ledger.getTask(taskId);
        if (!task) throw new Error("Task not found: " + redactSecrets(taskId));
        if (task.status !== "OPEN") throw new Error("Session Relay requires an OPEN task");
        const { freeze_seq } = getSpecState(ledger, taskId, { metadataOnly: true });
        const repos = ledger.getTaskRepos(taskId).map((attachment) => {
          try {
            const { repo, branch, head } = currentTaskCheckout(ledger.workbenchRoot, attachment);
            return { repo: redactSecrets(repo), branch: redactSecrets(branch), head };
          } catch (error) {
            throw new Error(
              redactSecrets(error instanceof Error ? error.message : "Cannot inspect task checkout"),
            );
          }
        });
        const payload: RelaySnapshot = {
          summary: redactSecrets(summary),
          next: redactSecrets(next),
          completed: (options.completed ?? []).map(redactSecrets),
          remaining: (options.remaining ?? []).map(redactSecrets),
          risk: (options.risk ?? []).map(redactSecrets),
          freeze_seq,
          repos,
        };
        const event = appendEventInTx(ledger.db, {
          task_id: taskId,
          event_type: relayEventType,
          actor: "agent",
          session_id: lifecycleSession(),
          payload,
        });
        const { seq } = event;
        const rows = relayRows({ ...payload, seq }).map((row) => "- " + row);
        undo = publishRelayCard(
          ledger.workbenchRoot,
          taskId,
          ["# Session Relay", "", ...rows, ""].join("\n"),
        );
        return {
          task_id: taskId,
          seq,
          relay_path: `.workbench/runs/${taskId}/relay.md`,
          repos,
          guidance: "You can safely close the old main session. Open a new main session and run $ready.",
        };
      },
      { archiveFiles: true },
    );
  } catch (error) {
    if (undo) {
      try {
        undo();
      } catch (rollbackError) {
        throw new Error("Relay registration failed and its card could not be restored", {
          cause: new AggregateError([error, rollbackError]),
        });
      }
    }
    throw error;
  }
}
