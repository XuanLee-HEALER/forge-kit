import { matchesUiSchema } from "../../ledger/ui-queries/schema";
import { readLedgerSchemaVersion, supportsTaskInspection } from "../../ledger/base/schema-version";
import { accessSync, constants, type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { verify, verifyMaterialized } from "../../ledger/base/chain-check";
import * as queries from "../../ledger/base/read-queries";
import type { TaskQueryReader } from "../../ledger/base/read-queries";
import { getSpecState } from "../../ledger/spec/spec-state";
import { canonicalRepoPath } from "../../workbench/config";
import { ledgerDbPath } from "../../ledger/base/types";
import { openReadonlySqliteWithMode } from "../../shared/sqlite-readonly";
import { realpathWithin } from "../../shared/fs-safe";
import { UiError } from "../http/http-error";
import { ledgerDataVersion } from "../../ledger/ui-queries/revision";

export interface ReadLedger extends TaskQueryReader {
  verify(taskId?: string): ReturnType<typeof verify>;
}

/** Bind task queries to the existing readonly connection; the snapshot owner closes it. */
export function readLedger(db: Database, workbenchRoot: string): ReadLedger {
  const ledger: ReadLedger = {
    db,
    workbenchRoot,
    getTask: (taskId) => queries.getTask(db, taskId),
    getTaskRepos: (taskId) => queries.getTaskRepos(ledger, taskId),
    getTaskBlockers: (taskId) => queries.getTaskBlockers(db, taskId),
    getTaskEvents: (taskId) => queries.getTaskEvents(db, taskId),
    listOpenTasks: () => queries.listOpenTasks(db),
    getSpecState: (taskId) => getSpecState(ledger, taskId),
    verify: (taskId) => (db.inTransaction ? verify(ledger, taskId) : verifyMaterialized(ledger, taskId)),
  };
  return ledger;
}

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

/** An optimistic read was invalidated by changing inputs; safe to reschedule internally. */
export class InputDrift extends UiError {
  constructor() {
    super(503, "ledger_unavailable", "The ledger could not be read. Check it locally and retry.", true);
  }
}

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
    if (!stat.isFile() || stat.nlink !== 1n) throw ledgerError(new Error());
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
export function checkLedger(root: string) {
  requireOnlineRoot(root);
  try {
    const directory = join(root, ".workbench", "ledger");
    const workbench = checkDirectory(join(root, ".workbench"));
    const ledgerDirectory = checkDirectory(directory);
    const path = ledgerDbPath(root);
    const main = lstatSync(path, { bigint: true });
    if (!main.isFile() || main.nlink !== 1n || realpathWithin(root, path, { includeRoot: false }) !== path)
      throw ledgerError(new Error());
    const wal = sidecar(path + "-wal");
    const shm = sidecar(path + "-shm");
    const journal = sidecar(path + "-journal");
    const identities = [checkDirectory(root), workbench, ledgerDirectory, main];
    for (const directory of [root, join(root, ".workbench"), dirname(path)])
      accessSync(directory, constants.R_OK | constants.X_OK);
    accessSync(path, constants.R_OK);
    for (const [suffix, stat] of [
      ["-wal", wal],
      ["-shm", shm],
    ] as const)
      if (stat) accessSync(path + suffix, constants.R_OK);
    const access = [
      writable(dirname(path)),
      writable(path),
      wal && writable(path + "-wal"),
      shm && writable(path + "-shm"),
    ];
    const identity = identities.map(({ dev, ino }) => dev + ":" + ino).join("/");
    const layout = JSON.stringify([
      identities.map(fileLayout),
      ...[wal, shm, journal].map(fileLayout),
      access,
    ]);
    const quiet = JSON.stringify([layout, fileVersion(main), fileVersion(wal)]);
    return { path, identity, layout, quiet, wal };
  } catch (error) {
    if (missingPath(error)) throw ledgerMissing();
    throw error;
  }
}

function fileLayout(stat: BigIntStats | null): string | null {
  return stat && [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid].join(":");
}

function fileVersion(stat: BigIntStats | null): string | null {
  return stat && [stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") return false;
    throw error;
  }
}

/** Probe the schema without migrating it, touching event contents, or running a chain check. */
export function checkSchema(ledger: ReadLedger): void {
  const version = readLedgerSchemaVersion(ledger.db);
  const parentSchema = supportsTaskInspection(version);
  if (version !== 6 && !parentSchema) throw ledgerIncompatible();
  if (!matchesUiSchema(ledger.db, parentSchema)) throw ledgerIncompatible();
}

/** Read outside a long SQLite transaction and reject any cross-query revision drift. */
function readChecked<T>(root: string, read: (ledger: ReadLedger, database: string) => T, short: boolean): T {
  try {
    const before = checkLedger(root);
    const { db, mode } = openReadonlySqliteWithMode(before.path, 2000);
    try {
      const opened = checkLedger(root);
      if (before.identity !== opened.identity || (mode === "immutable" && before.quiet !== opened.quiet))
        throw new InputDrift();
      db.function("canonical_repo", (repo) =>
        typeof repo === "string" ? canonicalRepoPath(root, repo) : null,
      );
      db.run("PRAGMA foreign_keys = ON;");
      const ledger = readLedger(db, root);
      const revision = ledgerDataVersion(db);
      const run = () => {
        checkSchema(ledger);
        return read(ledger, opened.identity);
      };
      let result: T;
      try {
        result = short ? db.transaction(run)() : run();
      } catch (error) {
        if (!short && mode !== "immutable" && revision !== ledgerDataVersion(db)) throw new InputDrift();
        throw error;
      }
      const current = checkLedger(root);
      if (
        opened.layout !== current.layout ||
        (mode === "immutable" ? opened.quiet !== current.quiet : !short && revision !== ledgerDataVersion(db))
      )
        throw new InputDrift();
      return result;
    } finally {
      db.close();
    }
  } catch (error) {
    throw ledgerError(error);
  }
}

/** Short pure database reads retain the original consistent SQLite snapshot contract. */
export function withReadLedger<T>(root: string, read: (ledger: ReadLedger, database: string) => T): T {
  return readChecked(root, read, true);
}

/** Heavy materialization runs outside transactions with optimistic revision validation. */
export function withMaterializedLedger<T>(
  root: string,
  read: (ledger: ReadLedger, database: string) => T,
): T {
  return readChecked(root, read, false);
}
