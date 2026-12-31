import type { Database } from "bun:sqlite";

/** SQLite change counter, comparable only between reads on the same locking connection. */
export function ledgerDataVersion(db: Database): number {
  const value = db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
  if (value === undefined || !Number.isSafeInteger(value)) throw new Error("Invalid ledger revision");
  return value;
}
