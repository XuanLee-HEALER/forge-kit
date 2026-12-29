import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/store";

test("Ledger releases its acquired connection on initialization failure", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-ledger-init-"));
  try {
    const seed = new Ledger(root);
    seed.openTask({ task_id: "seed", title: "fixture", endpoint: "investigation", depth: "targeted" });
    seed.closeDb();
    for (const readonly of [false, true]) {
      for (const stage of ["function", "pragma", "schema"] as const) {
        if (readonly && stage === "schema") continue;
        const failure = new Error(stage);
        const closed: Database[] = [];
        let failed: Database | undefined;
        const originalClose = Database.prototype.close;
        const originalRun = Database.prototype.run;
        const originalFunction = Database.prototype.function;
        const closeSpy = spyOn(Database.prototype, "close").mockImplementation(function (this: Database) {
          closed.push(this);
          return originalClose.call(this);
        });
        const functionSpy = spyOn(Database.prototype, "function").mockImplementation(function (
          this: Database,
          name: string,
          optionsOrFn: Parameters<Database["function"]>[1] | Parameters<Database["function"]>[2],
          fn?: Parameters<Database["function"]>[2],
        ) {
          if (stage === "function") {
            failed = this;
            throw failure;
          }
          return typeof optionsOrFn === "function"
            ? originalFunction.call(this, name, {}, optionsOrFn)
            : originalFunction.call(this, name, optionsOrFn, fn!);
        });
        const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (
          this: Database,
          ...args: Parameters<Database["run"]>
        ) {
          if (stage === "pragma" && String(args[0]).includes("foreign_keys = ON")) {
            failed = this;
            throw failure;
          }
          return originalRun.apply(this, args);
        });
        const querySpy = spyOn(Database.prototype, "query");
        if (stage === "schema") {
          // A schema version from the future fails inside ensureInitialized.
          const raw = new Database(seed.dbPath);
          raw.run("PRAGMA user_version = 999;");
          raw.close();
          closed.length = 0;
        }
        let actual: unknown;
        try {
          try {
            const unexpected = new Ledger(root, { readonly });
            unexpected.closeDb();
          } catch (error) {
            actual = error;
          }
          if (stage === "schema") {
            expect(String(actual)).toContain("Unsupported newer ledger schema");
            // The schema check must execute on the connection that was closed.
            const callIndex = querySpy.mock.calls.findIndex(([sql]) => sql === "PRAGMA user_version");
            expect(callIndex).toBeGreaterThanOrEqual(0);
            failed = querySpy.mock.contexts[callIndex] as Database;
          } else {
            expect(actual).toBe(failure);
          }
          expect(failed).toBeDefined();
          expect(closed).toHaveLength(1);
          expect(closed[0]).toBe(failed!);
        } finally {
          querySpy.mockRestore();
          runSpy.mockRestore();
          functionSpy.mockRestore();
          closeSpy.mockRestore();
          if (failed && !closed.includes(failed)) failed.close();
          if (stage === "schema") {
            const raw = new Database(seed.dbPath);
            raw.run("PRAGMA user_version = 9;");
            raw.close();
          }
        }
        const reopened = new Ledger(root, { readonly, busyTimeoutMs: 1234 });
        try {
          expect(reopened.getTask("seed")?.title).toBe("fixture");
          expect(reopened.db.query("SELECT canonical_repo('.') AS repo").get()).toEqual({ repo: "." });
          expect(reopened.db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 1234 });
          expect(reopened.db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
          expect(reopened.db.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
          if (readonly) {
            expect(() => reopened.db.run("CREATE TABLE forbidden_fixture (id INTEGER)")).toThrow();
          } else {
            reopened.db.run("CREATE TABLE writable_fixture (id INTEGER)");
            reopened.db.run("DROP TABLE writable_fixture");
          }
        } finally {
          reopened.closeDb();
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
