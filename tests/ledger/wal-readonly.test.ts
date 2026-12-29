import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readAuditDatabase } from "../../src/ledger/archive/files-reader";
import { Ledger } from "../../src/ledger/ledger";
import { ledgerDbPath } from "../../src/ledger/base/types";
import { withReadLedger } from "../../src/ui/projections/ledger-reader";
import { isolateHome } from "../helpers/hermetic";

isolateHome();

let dir: string;
const initial = "initial-task";
const newer = "newer-task";
const later = "later-task";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-wal-contract-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function addTask(ledger: Ledger, task_id: string) {
  ledger.openTask({ task_id, title: task_id, endpoint: "local", depth: "targeted" });
}

function quiet(root = dir, task = initial) {
  const ledger = new Ledger(root);
  try {
    addTask(ledger, task);
    expect(ledger.db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(ledger.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual({
      busy: 0,
      log: 0,
      checkpointed: 0,
    });
  } finally {
    ledger.closeDb();
  }
  const path = ledgerDbPath(root);
  // macOS SQLite may persist empty sidecars after a successful close. Construct
  // the main-only fixture from the proven checkpoint, before any tested reader.
  if (existsSync(path + "-wal")) {
    expect(statSync(path + "-wal").size).toBe(0);
    rmSync(path + "-wal");
  }
  rmSync(path + "-shm", { force: true });
  chmodSync(path, 0o600);
  chmodSync(dirname(path), 0o700);
  expect(readdirSync(dirname(path))).toEqual(["ledger.sqlite"]);
  return path;
}

function taskIds(db: Database) {
  return db.query("SELECT task_id FROM tasks ORDER BY task_id").values().flat();
}

function schema(db: Database) {
  return db.query("SELECT * FROM sqlite_schema ORDER BY name").all();
}

function fileState(path: string) {
  const { dev, ino, mode } = statSync(path);
  return { dev, ino, mode, content: readFileSync(path) };
}

function directoryState(path: string) {
  return readdirSync(dirname(path))
    .sort()
    .map((name) => [name, fileState(join(dirname(path), name))]);
}

function assertReadOnly(db: Database) {
  const before = db.query("SELECT * FROM tasks ORDER BY task_id").all();
  const exemptions = db.query("SELECT * FROM exemptions ORDER BY id").all();
  const beforeSchema = schema(db);
  for (const sql of [
    "INSERT INTO exemptions (repo, branch, reason, created_at) VALUES ('fixture', 'branch', 'reason', '2026-01-01')",
    "UPDATE tasks SET title = 'changed'",
    "DELETE FROM tasks",
    "CREATE TABLE injected (value TEXT)",
    "DROP TABLE tasks",
  ]) {
    let failure: unknown;
    try {
      db.run(sql);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "SQLITE_READONLY" });
  }
  expect(db.query("SELECT * FROM tasks ORDER BY task_id").all()).toEqual(before);
  expect(db.query("SELECT * FROM exemptions ORDER BY id").all()).toEqual(exemptions);
  expect(schema(db)).toEqual(beforeSchema);
}

const readers = {
  ledger: <T>(root: string, read: (db: Database) => T) => {
    const ledger = new Ledger(root, { readonly: true });
    try {
      return read(ledger.db);
    } finally {
      ledger.closeDb();
    }
  },
  audit: <T>(root: string, read: (db: Database) => T) => {
    const db = readAuditDatabase(root);
    if (!db) throw new Error("Expected audit database");
    try {
      return read(db);
    } finally {
      db.close();
    }
  },
  ui: <T>(root: string, read: (db: Database) => T) => withReadLedger(root, (ledger) => read(ledger.db)),
};

type Entry = keyof typeof readers;
const entries: Entry[] = ["ledger", "audit", "ui"];

function restrict(path: string, entry: Entry, action: () => void) {
  expect(process.getuid?.()).not.toBe(0);
  const directory = dirname(path);
  const original = statSync(directory).mode & 0o777;
  const mainMode = statSync(path).mode & 0o777;
  chmodSync(path, entry === "audit" ? 0o400 : 0o444);
  chmodSync(directory, entry === "audit" ? 0o500 : 0o555);
  try {
    const probe = join(directory, "permission-probe");
    try {
      expect(() => writeFileSync(probe, "probe", { flag: "wx" })).toThrow();
      expect(existsSync(probe)).toBe(false);
    } finally {
      if (existsSync(probe)) {
        chmodSync(directory, original);
        rmSync(probe);
      }
    }
    action();
  } finally {
    chmodSync(directory, original);
    chmodSync(path, mainMode);
  }
}

test.each(entries)("T01/T10 %s reads a fresh quiet WAL", (entry) => {
  const path = quiet();
  const before = fileState(path);
  readers[entry](dir, (db) => {
    expect(taskIds(db)).toEqual([initial]);
    expect(db.query("SELECT event_type FROM events").values()).toEqual([["TASK_OPENED"]]);
    assertReadOnly(db);
  });
  expect(fileState(path)).toEqual(before);
});

test("T03 missing ledger cannot be created; old schema is not migrated", () => {
  const path = ledgerDbPath(dir);
  expect(() => new Ledger(dir, { readonly: true })).toThrow();
  expect(existsSync(dirname(path))).toBe(false);
  mkdirSync(dirname(path), { recursive: true });
  expect(() => new Ledger(dir, { readonly: true })).toThrow();
  expect(readdirSync(dirname(path))).toEqual([]);
  writeFileSync(path, "");
  const empty = fileState(path);
  readers.ledger(dir, (db) => expect(schema(db)).toEqual([]));
  expect(fileState(path)).toEqual(empty);
  {
    using db = new Database(path, { create: true });
    db.run("CREATE TABLE historical (value TEXT)");
    db.run("INSERT INTO historical VALUES ('old')");
  }
  const before = fileState(path);
  readers.ledger(dir, (db) => {
    expect(db.query("SELECT value FROM historical").values()).toEqual([["old"]]);
    expect(() => db.query("SELECT * FROM tasks").all()).toThrow("no such table");
    expect(schema(db)).toHaveLength(1);
  });
  expect(fileState(path)).toEqual(before);
});

test.each(entries)("T04/T10 %s reads permission-restricted quiet WAL without pollution", (entry) => {
  const path = quiet();
  restrict(path, entry, () => {
    const before = directoryState(path);
    readers[entry](dir, (db) => {
      expect(taskIds(db)).toEqual([initial]);
      if (entry !== "ui") assertReadOnly(db);
    });
    expect(directoryState(path)).toEqual(before);
  });
});

test("T04 existing empty WAL survives fallback unchanged", () => {
  const path = quiet();
  writeFileSync(path + "-wal", "", { mode: 0o600 });
  restrict(path, "ledger", () => {
    const before = directoryState(path);
    readers.ledger(dir, (db) => {
      expect(taskIds(db)).toEqual([initial]);
      assertReadOnly(db);
    });
    expect(directoryState(path)).toEqual(before);
  });
});

test("T04 readonly main file in writable directory preserves normal write access", () => {
  const path = quiet();
  chmodSync(path, 0o444);
  try {
    const before = fileState(path);
    readers.ledger(dir, (db) => expect(taskIds(db)).toEqual([initial]));
    expect(fileState(path)).toEqual(before);
  } finally {
    chmodSync(path, 0o600);
  }
  const ledger = new Ledger(dir);
  try {
    addTask(ledger, newer);
    expect(taskIds(ledger.db)).toEqual([initial, newer]);
  } finally {
    ledger.closeDb();
  }
});

test("T05 fallback encodes punctuation and Unicode in the exact path", () => {
  const root = join(dir, "space %25 ? # 账本");
  quiet(join(dir, "space %25 "), "neighbor");
  const path = quiet(root);
  restrict(path, "ledger", () => {
    const before = directoryState(path);
    readers.ledger(root, (db) => expect(taskIds(db)).toEqual([initial]));
    expect(directoryState(path)).toEqual(before);
  });
});

// Copy only the checkpointed main database to prove the new record lives in WAL.
function assertCheckpointContainsOnlyInitial(path: string) {
  expect(statSync(path + "-wal").size).toBeGreaterThan(0);
  const checkpoint = join(dir, "checkpoint.sqlite");
  copyFileSync(path, checkpoint);
  try {
    using db = new Database(checkpoint);
    expect(taskIds(db)).toEqual([initial]);
  } finally {
    rmSync(checkpoint);
  }
}

function active(root: string) {
  quiet(root);
  const writer = new Ledger(root);
  try {
    writer.db.run("PRAGMA wal_autocheckpoint=0");
    addTask(writer, newer);
    assertCheckpointContainsOnlyInitial(writer.dbPath);
    return writer;
  } catch (error) {
    writer.closeDb();
    throw error;
  }
}

test.each(entries)("T06/T10 %s sees active committed WAL and maintains its snapshot", (entry) => {
  const writer = active(dir);
  try {
    const path = ledgerDbPath(dir);
    for (const suffix of ["-wal", "-shm"]) chmodSync(path + suffix, 0o600);
    writer.db.run("BEGIN IMMEDIATE");
    try {
      writer.db.query("UPDATE tasks SET title = 'uncommitted' WHERE task_id = ?").run(initial);
      readers[entry](dir, (db) => {
        if (entry !== "ui") db.run("BEGIN");
        try {
          expect(taskIds(db)).toEqual([initial, newer]);
          expect(db.query("SELECT title FROM tasks WHERE task_id = ?").values(initial)).toEqual([[initial]]);
          writer.db.run("COMMIT");
          expect(db.query("SELECT title FROM tasks WHERE task_id = ?").values(initial)).toEqual([[initial]]);
        } finally {
          if (entry !== "ui") db.run("COMMIT");
        }
        if (entry !== "ui")
          expect(db.query("SELECT title FROM tasks WHERE task_id = ?").values(initial)).toEqual([
            ["uncommitted"],
          ]);
      });
      readers[entry](dir, (db) => {
        expect(db.query("SELECT title FROM tasks WHERE task_id = ?").values(initial)).toEqual([
          ["uncommitted"],
        ]);
      });
    } finally {
      if (writer.db.inTransaction) writer.db.run("ROLLBACK");
    }
  } finally {
    writer.closeDb();
  }
});

test("T06 first quiet read remains live across subsequent WAL commits", () => {
  const path = quiet();
  readers.ledger(dir, (db) => {
    let writer: Ledger | undefined;
    try {
      db.run("BEGIN");
      try {
        expect(taskIds(db)).toEqual([initial]);
        writer = new Ledger(dir);
        writer.db.run("PRAGMA wal_autocheckpoint=0");
        addTask(writer, later);
        assertCheckpointContainsOnlyInitial(path);
        expect(taskIds(db)).toEqual([initial]);
      } finally {
        db.run("COMMIT");
      }
      expect(taskIds(db)).toEqual([initial, later]);
      assertCheckpointContainsOnlyInitial(path);
    } finally {
      writer?.closeDb();
    }
  });
});

function uncheckpointedCopy(root: string) {
  const source = join(dir, "source");
  const writer = active(source);
  const path = ledgerDbPath(root);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    copyFileSync(writer.dbPath, path);
    copyFileSync(writer.dbPath + "-wal", path + "-wal");
  } finally {
    writer.closeDb();
  }
  chmodSync(path, 0o600);
  chmodSync(path + "-wal", 0o600);
  expect(statSync(path + "-wal").size).toBeGreaterThan(0);
  expect(readdirSync(dirname(path)).sort()).toEqual(["ledger.sqlite", "ledger.sqlite-wal"]);
  return path;
}

test.each(entries)(
  "T07/T10 %s rejects an unreadable nonempty WAL and preserves its committed data",
  (entry) => {
    const root = join(dir, "copy");
    const path = uncheckpointedCopy(root);
    restrict(path, entry, () => {
      const before = directoryState(path);
      expect(() => {
        using db = new Database(path, { readonly: true });
        taskIds(db);
      }).toThrow();
      expect(() => readers[entry](root, taskIds)).toThrow();
      expect(directoryState(path)).toEqual(before);
    });
    readers[entry](root, (db) => expect(taskIds(db)).toEqual([initial, newer]));
  },
);

test("T08 unknown WAL state must fail instead of reading an immutable snapshot", () => {
  const path = quiet();
  restrict(path, "ledger", () => {
    const before = directoryState(path);
    const probe = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "../helpers/wal-readonly-probe.ts"),
      dir,
    ]);
    expect(probe.exitCode).toBe(0);
    const result = JSON.parse(probe.stdout.toString());
    expect(result.rejected).toBe(true);
    expect(result.attempts).toBeGreaterThan(0);
    expect(directoryState(path)).toEqual(before);
  });
});

test("T09 audit rejects linked databases, unsafe permissions and sidecars", () => {
  const path = quiet();
  const alias = join(dir, "alias.sqlite");
  linkSync(path, alias);
  try {
    expect(() => readers.audit(dir, taskIds)).toThrow("Unsafe or inaccessible archive file");
  } finally {
    rmSync(alias);
  }
  chmodSync(path, 0o666);
  try {
    expect(() => readers.audit(dir, taskIds)).toThrow("Unsafe or inaccessible archive file");
  } finally {
    chmodSync(path, 0o600);
  }
  writeFileSync(alias, "", { mode: 0o600 });
  symlinkSync(alias, path + "-wal");
  expect(() => readers.audit(dir, taskIds)).toThrow("Unsafe or inaccessible archive file");
  expect(() => readers.ui(dir, taskIds)).toThrow("The ledger could not be read");
  expect(readFileSync(alias)).toEqual(Buffer.alloc(0));
});
