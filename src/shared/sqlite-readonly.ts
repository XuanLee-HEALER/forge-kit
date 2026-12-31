import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  type BigIntStats,
  closeSync,
  constants,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { samePhysicalFile } from "./fs-safe";

function missingSidecar(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function permissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM" || code === "EROFS";
}

function accessRestricted(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return false;
  } catch (error) {
    if (permissionError(error)) return true;
    throw error;
  }
}

const SQLITE_OPEN_READONLY = 0x01;
const SQLITE_OPEN_URI = 0x40;

function probe(path: string, busyMs: number, immutable = false): Database {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const db = new Database(path, immutable ? SQLITE_OPEN_READONLY | SQLITE_OPEN_URI : { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${busyMs};`);
    db.query("PRAGMA schema_version").get();
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the original readonly initialization error.
    }
    throw error;
  }
}

/** Preserve SQLite's native diagnostic for a missing or unreachable database without probing a replacement file. */
function inspectMain(path: string) {
  try {
    const physical = realpathSync.native(path);
    const directory = dirname(physical);
    const main = statSync(physical, { bigint: true });
    const parent = statSync(directory, { bigint: true });
    return { physical, directory, main, parent };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(path, { readonly: true });
    db.close();
    throw new Error("SQLite database changed during readonly open");
  }
}

function inspect(path: string) {
  const mainState = inspectMain(path);
  return {
    ...mainState,
    wal: missingSidecar(mainState.physical + "-wal"),
    shm: missingSidecar(mainState.physical + "-shm"),
  };
}

type State = ReturnType<typeof inspect>;

function requireSafe(state: State): void {
  if (!state.main.isFile() || state.main.nlink !== 1n || !state.parent.isDirectory())
    throw new Error("Unsafe SQLite database path");
  for (const sidecar of [state.wal, state.shm]) {
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1n)) throw new Error("Unsafe SQLite sidecar");
  }
}

function recheck(path: string, expected: State): State {
  const current = inspect(path);
  requireSafe(current);
  if (
    current.physical !== expected.physical ||
    !samePhysicalFile(current.main, expected.main) ||
    !samePhysicalFile(current.parent, expected.parent) ||
    current.main.mode !== expected.main.mode ||
    current.parent.mode !== expected.parent.mode
  )
    throw new Error("SQLite database changed during readonly open");
  return current;
}

/** Read the header out of process so closing a descriptor cannot release SQLite's process locks. */
function walHeader(path: string, expected: State): boolean {
  requireSafe(expected);
  recheck(path, expected);
  const result = spawnSync("/usr/bin/od", ["-An", "-v", "-tx1", "-N", "20", expected.physical], {
    encoding: "utf8",
    timeout: 2000,
    maxBuffer: 4096,
  });
  recheck(path, expected);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Could not inspect SQLite database header");
  const bytes = result.stdout.trim().split(/\s+/);
  return (
    bytes.length === 20 &&
    bytes.every((byte) => /^[0-9a-f]{2}$/.test(byte)) &&
    bytes.slice(0, 16).join("") === "53514c69746520666f726d6174203300" &&
    bytes[18] === "02" &&
    bytes[19] === "02"
  );
}

function cannotDeriveWritableSidecars(state: State): boolean {
  const mode = Number(state.main.mode & 0o666n);
  return (mode & 0o600) !== 0o600 && (!state.wal || !state.shm);
}

function requireEmptyWal(state: State): void {
  if (state.wal && state.wal.size !== 0n)
    throw new Error("Cannot safely read a SQLite database with a nonempty WAL without WAL locking");
}

/** Use immutable mode only after the caller has established a sidecar permission restriction. */
function immutableOpen(path: string, expected: State, busyMs: number): Database {
  const before = recheck(path, expected);
  requireEmptyWal(before);
  const uri = pathToFileURL(before.physical);
  uri.search = "mode=ro&immutable=1";
  const db = probe(uri.href, busyMs, true);
  try {
    const after = recheck(path, before);
    requireEmptyWal(after);
    for (const key of ["wal", "shm"] as const) {
      const previous = before[key];
      const current = after[key];
      if (
        Boolean(previous) !== Boolean(current) ||
        (previous && current && !samePhysicalFile(previous, current))
      )
        throw new Error("SQLite sidecar changed during readonly open");
    }
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the original readonly initialization error.
    }
    throw error;
  }
}

/** Establish permission restrictions using filesystem evidence, rather than SQLite's generic CANTOPEN. */
function sidecarAccessRestricted(state: State): boolean {
  return (
    ((!state.wal || !state.shm) && accessRestricted(state.directory, constants.W_OK | constants.X_OK)) ||
    (state.wal !== null && accessRestricted(state.physical + "-wal", constants.R_OK)) ||
    (state.shm !== null && accessRestricted(state.physical + "-shm", constants.R_OK | constants.W_OK))
  );
}

function isSidecarOpenFailure(error: unknown): boolean {
  const code = (error as { code?: string }).code ?? "";
  return /^SQLITE_(CANTOPEN(?:_|$)|READONLY_CANTLOCK$|READONLY_DIRECTORY$)/.test(code);
}

/** Open an existing SQLite database readonly, preparing a missing WAL only when necessary. */
export function openReadonlySqliteWithMode(
  path: string,
  busyMs = 0,
): { db: Database; mode: "locking" | "immutable" } {
  const initial = inspect(path);
  if (cannotDeriveWritableSidecars(initial) && walHeader(path, initial))
    return { db: immutableOpen(path, initial, busyMs), mode: "immutable" };

  try {
    return { db: probe(path, busyMs), mode: "locking" };
  } catch (error) {
    if (!isSidecarOpenFailure(error)) throw error;
    if (!walHeader(path, initial)) throw error;
    const current = recheck(path, initial);
    if (cannotDeriveWritableSidecars(current) || sidecarAccessRestricted(current))
      return { db: immutableOpen(path, current, busyMs), mode: "immutable" };
    if (current.wal) {
      if (!initial.wal) return { db: probe(path, busyMs), mode: "locking" };
      throw error;
    }

    const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = constants;
    let fd: number;
    try {
      fd = openSync(
        current.physical + "-wal",
        O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW,
        Number(current.main.mode & 0o666n),
      );
    } catch (createError) {
      const checked = recheck(path, current);
      if (permissionError(createError))
        return { db: immutableOpen(path, checked, busyMs), mode: "immutable" };
      if ((createError as NodeJS.ErrnoException).code !== "EEXIST") throw createError;
      return { db: probe(path, busyMs), mode: "locking" };
    }
    closeSync(fd);
    recheck(path, current);
    return { db: probe(path, busyMs), mode: "locking" };
  }
}

/** Open the established readonly mode, preserving the existing database-only API. */
export function openReadonlySqlite(path: string, busyMs = 0): Database {
  return openReadonlySqliteWithMode(path, busyMs).db;
}
