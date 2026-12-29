import { Database } from "bun:sqlite";
import { ledgerDbPath } from "../../src/ledger/base/types";
import { ensureInitialized } from "../../src/ledger/base/schema";

/**
 * Historical CLIs can only write v6. Project a single-level test fixture onto its original
 * columns while they run, then exercise the candidate migration before returning the receipt.
 * Preserve every event, including the historical binary's exact payload and hash.
 */
export function withLegacyLedger<T>(fixtureRoot: string, write: () => T): T {
  const db = new Database(ledgerDbPath(fixtureRoot), { create: false });
  try {
    db.transaction(() => {
      if (
        db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== 9 ||
        db.query("SELECT 1 FROM tasks WHERE parent_task_id IS NOT NULL LIMIT 1").get() ||
        db.query("SELECT 1 FROM break_glass LIMIT 1").get()
      )
        throw new Error("Expected a single-level v9 fixture without emergency records");
      db.run(
        `DROP TABLE break_glass_commands;
         DROP TABLE break_glass;
         DROP INDEX idx_tasks_parent;
         ALTER TABLE tasks DROP COLUMN parent_task_id;
         PRAGMA user_version=6`,
      );
    })();
    try {
      return write();
    } finally {
      ensureInitialized(db);
    }
  } finally {
    db.close();
  }
}
