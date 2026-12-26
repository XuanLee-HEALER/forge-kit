import type { TaskReadAccess } from "../base/types";

/** A phase exists only after a phase event was recorded in this task. */
export function phaseEnabled(ledger: Pick<TaskReadAccess, "db">, taskId: string): boolean {
  return !!ledger.db
    .query(
      "SELECT 1 FROM events WHERE task_id=? AND event_type IN ('PHASE_STARTED','PHASE_CHECKPOINTED','PHASE_PIVOTED') LIMIT 1",
    )
    .get(taskId);
}
