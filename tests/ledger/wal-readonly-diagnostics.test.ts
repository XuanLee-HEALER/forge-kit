import { SQLiteError } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { ledgerDbPath } from "../../src/ledger/base/types";
import { doctorWorkbench } from "../../src/workbench-ops/doctor";
import { initWorkbench } from "../../src/workbench-ops/install";
import { isolateHome } from "../helpers/hermetic";

isolateHome();

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-wal-diagnostics-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test.each([false, true])("T03 missing ledger retains SQLite CANTOPEN (parent exists: %s)", (parentExists) => {
  const path = ledgerDbPath(root);
  const parent = dirname(path);
  if (parentExists) mkdirSync(parent, { recursive: true });
  let failure: unknown;
  try {
    const ledger = new Ledger(root, { readonly: true });
    ledger.closeDb();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(SQLiteError);
  expect(failure).toMatchObject({ code: "SQLITE_CANTOPEN", message: "unable to open database file" });
  expect(existsSync(parent)).toBe(parentExists);
  if (parentExists) expect(readdirSync(parent)).toEqual([]);
});

test("T03 doctor diagnoses missing ledger without exposing the database path", () => {
  initWorkbench({ targetDir: root, kitRoot: join(import.meta.dir, "../.."), uiRegister: false });
  const path = ledgerDbPath(root);
  expect(doctorWorkbench(root).ok).toBe(true);
  for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
  const before = readdirSync(dirname(path)).sort();
  const doctor = doctorWorkbench(root);
  expect(doctor.ok).toBe(false);
  expect(doctor.issues.filter((issue) => issue.check === "ledger")).toEqual([
    {
      level: "error",
      check: "ledger",
      message: "Ledger check failed: SQLiteError: unable to open database file",
    },
  ]);
  expect(readdirSync(dirname(path)).sort()).toEqual(before);
});
