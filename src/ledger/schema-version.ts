import type { Database } from "bun:sqlite";

export const SCHEMA_VERSION = 8;

/** Read the ledger schema marker without initializing or migrating the connection. */
export function readLedgerSchemaVersion(db: Database): number | undefined {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
}

/** Recognize supported schemas with parent task projections. */
export function supportsTaskInspection(version: number | undefined): boolean {
  return version !== undefined && version >= 7 && version <= SCHEMA_VERSION;
}
