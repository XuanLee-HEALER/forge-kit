import type { Database } from "bun:sqlite";

/** SQLite change counter, comparable only between reads on the same locking connection. */
export function ledgerDataVersion(db: Database): number {
  const value = db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
  if (value === undefined || !Number.isSafeInteger(value)) throw new Error("Invalid ledger revision");
  return value;
}

/** Check task membership by its primary key without reading history or projecting task data. */
export function ledgerHasTask(db: Database, taskId: string): boolean {
  return (
    db
      .query<{ present: number }, [string]>("SELECT 1 AS present FROM tasks WHERE task_id = ?")
      .get(taskId) !== null
  );
}
