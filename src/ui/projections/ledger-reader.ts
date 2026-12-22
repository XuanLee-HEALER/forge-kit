import { readLedgerSchemaVersion, supportsTaskInspection } from "../../ledger/schema-version";
import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { verify } from "../../ledger/chain-check";
import * as queries from "../../ledger/read-queries";
import type { TaskQueryReader } from "../../ledger/read-queries";
import { getSpecState } from "../../ledger/spec/spec-state";
import { canonicalRepoPath } from "../../workbench/config";
import { ledgerDbPath } from "../../ledger/types";
import { realpathWithin } from "../../shared/fs-safe";
import { UiError } from "../http/http-error";

export interface ReadLedger extends TaskQueryReader {
  verify(taskId?: string): ReturnType<typeof verify>;
}

/** Bind task queries to the existing readonly connection; the snapshot owner closes it. */
function readLedger(db: Database, workbenchRoot: string): ReadLedger {
  const ledger: ReadLedger = {
    db,
    workbenchRoot,
    getTask: (taskId) => queries.getTask(db, taskId),
    getTaskRepos: (taskId) => queries.getTaskRepos(ledger, taskId),
    getTaskBlockers: (taskId) => queries.getTaskBlockers(db, taskId),
    getTaskEvents: (taskId) => queries.getTaskEvents(db, taskId),
    listOpenTasks: () => queries.listOpenTasks(db),
    getSpecState: (taskId) => getSpecState(ledger, taskId),
    verify: (taskId) => verify(ledger, taskId),
  };
  return ledger;
}

const schemaObjects = [
  "tasks",
  "task_repos",
  "task_blockers",
  "events",
  "events_fts",
  "runbooks",
  "fast_track_envelopes",
  "exact_ship_envelopes",
  "ship_action_receipts",
  "task_handoffs",
  "releases",
  "release_items",
];

export const ledgerMissing = () =>
  new UiError(
    503,
    "ledger_missing",
    "The instance ledger has not been created. Retry after Forge creates it.",
    true,
  );

const ledgerIncompatible = () =>
  new UiError(
    503,
    "ledger_incompatible",
    "The ledger schema is incompatible. Retry with matching Forge and UI versions.",
    true,
  );

/** Map database and filesystem failures to fixed diagnostics. */
export function ledgerError(error: unknown): UiError {
  if (error instanceof UiError) return error;
  const { code, message } = error as { code?: string; message?: string };
  if (/^SQLITE_(BUSY|LOCKED)/.test(code ?? ""))
    return new UiError(503, "ledger_busy", "The ledger is busy. Retry shortly.", true);
  if (
    /^SQLITE_SCHEMA/.test(code ?? "") ||
    /no such (?:table|column)|has no column named/i.test(message ?? "")
  )
    return ledgerIncompatible();
  return new UiError(
    503,
    "ledger_unavailable",
    "The ledger could not be read. Check it locally and retry.",
    true,
  );
}

/** Check a canonical registered root and distinguish absence from permission problems. */
export function rootOnline(root: string): boolean | null {
  try {
    return lstatSync(root).isDirectory() && realpathSync.native(root) === root ? true : null;
  } catch (error) {
    return missingPath(error) ? false : null;
  }
}

/** Treat only a missing path or a missing directory component as absent. */
export function missingPath(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Validate a physical directory. Registered roots cannot redirect through symlinks. */
function checkDirectory(path: string): BigIntStats {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(path) !== path) throw ledgerError(new Error());
  return stat;
}

/** Reject unsafe sidecars whenever present. Missing files can be normal in rollback mode. */
function sidecar(path: string): BigIntStats | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw ledgerError(new Error());
    return stat;
  } catch (error) {
    if (missingPath(error)) return null;
    throw error;
  }
}

/** Refuse a missing or redirected registered root using the instance's standard error contract. */
export function requireOnlineRoot(root: string): void {
  const online = rootOnline(root);
  if (online === false)
    throw new UiError(503, "instance_offline", "The instance root is missing. Restore it and retry.", true);
  if (online === null)
    throw new UiError(
      503,
      "instance_offline",
      "The instance root cannot be verified. Check it locally and retry.",
      true,
    );
}

/** Identify the directory and main file before SQLite opens them, and reject unsafe SQLite sidecars. */
function checkLedger(root: string) {
  requireOnlineRoot(root);
  try {
    const directory = join(root, ".workbench", "ledger");
    const workbench = checkDirectory(join(root, ".workbench"));
    const ledgerDirectory = checkDirectory(directory);
    const path = ledgerDbPath(root);
    const main = lstatSync(path, { bigint: true });
    if (!main.isFile() || realpathWithin(root, path, { includeRoot: false }) !== path)
      throw ledgerError(new Error());
    for (const suffix of ["-wal", "-shm", "-journal"]) sidecar(path + suffix);
    return { path, identities: [checkDirectory(root), workbench, ledgerDirectory, main] };
  } catch (error) {
    if (missingPath(error)) throw ledgerMissing();
    throw error;
  }
}

/** Probe the schema without migrating it, touching event contents, or running a chain check. */
function checkSchema(ledger: ReadLedger): void {
  const version = readLedgerSchemaVersion(ledger.db);
  const parentSchema = supportsTaskInspection(version);
  if (version !== 6 && !parentSchema) throw ledgerIncompatible();
  const hasParent = ledger.db
    .query("SELECT 1 FROM pragma_table_info('tasks') WHERE name='parent_task_id'")
    .get();
  if (Boolean(hasParent) !== parentSchema) throw ledgerIncompatible();
  const placeholders = schemaObjects.map(() => "?").join(",");
  const row = ledger.db
    .query<{ count: number }, string[]>(
      `SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='table' AND name IN (${placeholders})`,
    )
    .get(...schemaObjects);
  if (row?.count !== schemaObjects.length) throw ledgerIncompatible();
}

/** Open an existing compatible ledger for one synchronous snapshot and always close it. */
export function withReadLedger<T>(root: string, read: (ledger: ReadLedger, database: string) => T): T {
  try {
    const checked = checkLedger(root);
    const db = new Database(checked.path, { readonly: true });
    try {
      db.function("canonical_repo", (repo) =>
        typeof repo === "string" ? canonicalRepoPath(root, repo) : null,
      );
      db.exec("PRAGMA busy_timeout = 2000;");
      db.exec("PRAGMA foreign_keys = ON;");
      const ledger = readLedger(db, root);
      const result = db.transaction(() => {
        checkSchema(ledger);
        return read(ledger, checked.identities.map(({ dev, ino }) => dev + ":" + ino).join("/"));
      })();
      const current = checkLedger(root);
      if (
        current.identities.some((stat, index) => {
          const original = checked.identities[index];
          return original.dev !== stat.dev || original.ino !== stat.ino;
        })
      )
        throw ledgerError(new Error());
      return result;
    } finally {
      db.close();
    }
  } catch (error) {
    throw ledgerError(error);
  }
}
