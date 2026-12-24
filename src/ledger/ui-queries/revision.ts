import { readLedgerSchemaVersion, supportsTaskInspection } from "../base/schema-version";
import { createSha256 } from "../../shared/hash";
import type { TaskReadAccess } from "../base/types";
import { evidenceHistoryEventTypes, milestoneTypes } from "./history";

const approvalTables = [
  ["task_blockers", "task_id, blocker_id"],
  ["runbooks", "runbook_id"],
  ["fast_track_envelopes", "envelope_id"],
  ["releases", "release_id"],
  ["release_items", "release_id, merge_order, task_id, repo, pr_number"],
] as const;

const gateEventTypes = [
  ...evidenceHistoryEventTypes,
  "TASK_CLOSED",
  "EVIDENCE_ADVANCED",
  "CHILD_ABSORBED",
  "CHILD_DISCARDED",
  "RISK_WAIVER_CREATED",
  "RISK_WAIVER_APPROVED",
  "RISK_WAIVER_REVOKED",
];
const detailEventTypes = [
  ...new Set([
    ...gateEventTypes,
    ...milestoneTypes,
    "SHIP_ACTION_CONFIRMED",
    "FAST_TRACK_REDEEMED",
    "FAST_TRACK_DEGRADED",
  ]),
];

/** Digest the current snapshot's applicable rows without decoding ledger payloads. */
export function ledgerRevision(
  ledger: Pick<TaskReadAccess, "db" | "getTask">,
  database: string,
  id: string | undefined,
): string {
  const hash = createSha256().update(JSON.stringify(database));
  function add(row: unknown) {
    hash.update(JSON.stringify(row)).update("\n");
  }
  function table(sql: string, ...bindings: string[]) {
    add([sql, bindings]);
    for (const row of ledger.db.query<unknown, string[]>(sql).iterate(...bindings)) add(row);
  }
  table("SELECT COUNT(*) FROM events");
  table("SELECT MAX(id) FROM events");
  if (id !== undefined) table("SELECT COUNT(*) FROM tasks");
  for (const [name, order] of approvalTables) table("SELECT * FROM " + name + " ORDER BY " + order);
  const types = (id === undefined ? gateEventTypes : detailEventTypes)
    .map((type) => "'" + type + "'")
    .join(",");
  if (id === undefined) {
    // Archived cards expose evidence too. Stream the relevant rows once, including close witnesses.
    table("SELECT * FROM tasks ORDER BY task_id");
    table("SELECT * FROM task_repos ORDER BY task_id, repo, branch");
    table("SELECT * FROM events WHERE event_type IN (" + types + ") ORDER BY task_id, seq");
  } else {
    const task = ledger.getTask(id);
    add(task);
    table("SELECT * FROM task_repos WHERE task_id=? ORDER BY repo, branch", id);
    table("SELECT * FROM events WHERE task_id=? AND event_type IN (" + types + ") ORDER BY seq", id);
    if (task?.parent_task_id) add(ledger.getTask(task.parent_task_id));
    else if (supportsTaskInspection(readLedgerSchemaVersion(ledger.db))) {
      const children = "SELECT task_id FROM tasks WHERE parent_task_id=?";
      table("SELECT * FROM tasks WHERE parent_task_id=? ORDER BY task_id", id);
      table(`SELECT * FROM task_repos WHERE task_id IN (${children}) ORDER BY task_id,repo,branch`, id);
      table(
        `SELECT * FROM events WHERE task_id IN (${children}) AND event_type='TASK_CLOSED' ORDER BY task_id,seq`,
        id,
      );
    }
  }
  return hash.digest("hex");
}
