import { expect, test } from "bun:test";
import { pruneHeavyRuns } from "../../src/ledger/maintenance/heavy-runs";
import { Ledger } from "../../src/ledger/ledger";
import { runs, withCleanupFixture } from "./heavy-runs-extension-fixture";

test("heavy runs validates the entire selection before applying and never lists unrelated tasks", () => {
  withCleanupFixture(({ s, open, close, ledger, prune, call }) => {
    const dir = (id: string) => `${runs}/${id}/node_modules`;
    for (const id of ["first", "second", "third", "other", "empty", "active"]) {
      open(id);
      if (id === "second") ledger("cancel", id, "--reason", "fixture");
      else if (id === "third") ledger("abandon", id, "--reason", "fixture", "--json");
      else if (id !== "active") close(id);
      if (id !== "empty") s.privateFile(dir(id) + "/sample", id);
    }
    const db = new Ledger(s.work);
    try {
      expect(pruneHeavyRuns(db, false, ["empty"]).candidates).toEqual([]);
      expect(pruneHeavyRuns(db, false, ["first", "first"]).candidates).toEqual([dir("first")]);
      expect(() => pruneHeavyRuns(db, true, ["first", "unknown", "active"])).toThrow(/unknown.*active/);
    } finally {
      db.closeDb();
    }
    for (const mode of [[], ["--before", "1"], ["--runs-only"], ["--audit-traces-only"]]) {
      const result = call("ledger", "prune", ...mode, "--task", "first", "--apply");
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("--heavy-runs");
    }
    const invalid = call(
      "ledger",
      "prune",
      "--heavy-runs",
      "--task",
      "first",
      "--task",
      "active",
      "--task",
      "missing",
      "--apply",
    );
    expect(invalid.code).not.toBe(0);
    expect(invalid.err).toMatch(/active.*OPEN.*missing/);
    const single = prune("--task", "first");
    expect(single.candidates).toEqual([dir("first")]);
    expect(JSON.stringify(single)).not.toContain(runs + "/other");
    const applied = prune(
      "--task",
      "first",
      "--task",
      "second",
      "--task",
      "third",
      "--task",
      "first",
      "--apply",
    );
    expect(applied.deleted.sort()).toEqual([dir("first"), dir("second"), dir("third")]);
    expect(s.read(dir("other") + "/sample")).toBe("other");
  });
}, 30000);
