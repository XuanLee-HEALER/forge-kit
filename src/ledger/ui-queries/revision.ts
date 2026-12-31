import type { Database } from "bun:sqlite";
export { ledgerDataVersion } from "../base/revision";

/** Check task membership by its primary key without reading history or projecting task data. */
export function ledgerHasTask(db: Database, taskId: string): boolean {
  return (
    db
      .query<{ present: number }, [string]>("SELECT 1 AS present FROM tasks WHERE task_id = ?")
      .get(taskId) !== null
  );
}
