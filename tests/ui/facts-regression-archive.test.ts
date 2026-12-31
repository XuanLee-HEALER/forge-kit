import { expect, spyOn, test } from "bun:test";
import * as hashes from "../../src/ledger/base/types";
import * as history from "../../src/ledger/ui-queries/history";
import { inspectLedger } from "../../src/ledger/maintenance/doctor";
import { readLedger } from "../../src/ui/projections/ledger-reader";
import { ArchivedSummaries, archivedPage } from "../../src/ui/projections/task-projections";
import { httpFixture, openTask } from "./http-fixture";

test("A05 UI chain verification hashes after releasing read transactions and detects invalid evidence", async () => {
  const f = httpFixture();
  try {
    const w = f.workspace("chain");
    const ledger = w.ledger!;
    openTask(ledger, "chain-task");
    ledger.recordDecision({ task_id: "chain-task", key: "fixture", summary: "Original decision" });
    const reader = readLedger(ledger.db, w.path);
    const compute = hashes.computeEntryHash;
    const observations: boolean[] = [];
    const spy = spyOn(hashes, "computeEntryHash").mockImplementation((fields) => {
      observations.push(reader.db.inTransaction);
      return compute(fields);
    });
    try {
      const expectedCount = ledger.getTaskEvents("chain-task").length;
      expect(reader.verify()).toMatchObject({ ok: true, checked_tasks: 1, checked_events: expectedCount });
      expect(observations).toEqual(Array(expectedCount).fill(false));
      observations.length = 0;
      const issues: Parameters<typeof inspectLedger>[2] = [];
      inspectLedger(reader, 100, issues, []);
      expect(issues.filter(({ check }) => check === "ledger")).toEqual([]);
      expect(observations).toEqual(Array(expectedCount).fill(false));
      // Alter a disposable ledger to confirm the verifier still performs actual integrity checks.
      ledger.db.query("UPDATE tasks SET tip_hash=? WHERE task_id=?").run("invalid", "chain-task");
      expect(reader.verify().errors).toContainEqual(
        expect.stringContaining("tip_hash does not match latest event"),
      );
    } finally {
      spy.mockRestore();
    }
  } finally {
    await f.close();
  }
});

test("A07 a full archive beyond cache capacity preserves existing summary hits on repeated reads", async () => {
  const f = httpFixture();
  try {
    const w = f.workspace("archive");
    const ledger = w.ledger!;
    for (let i = 0; i < 1025; i++) {
      const id = "archive-" + String(i).padStart(4, "0");
      openTask(ledger, id);
      ledger.cancelTask({ task_id: id, reason: "Fixture archive" });
    }
    const reader = readLedger(ledger.db, w.path);
    const cache = new ArchivedSummaries();
    const probe = spyOn(history, "readEvidenceHistoryEvents");
    try {
      const cold = archivedPage(reader, w.dbPath, cache);
      expect(cold.archived_tasks).toHaveLength(1025);
      expect(probe).toHaveBeenCalledTimes(1025);
      probe.mockClear();
      const warm = archivedPage(reader, w.dbPath, cache);
      expect(warm).toEqual(cold);
      expect(probe.mock.calls.length).toBeLessThan(10);
      probe.mockClear();
      const page = archivedPage(reader, w.dbPath, cache, { limit: 100, cursor: 100 });
      expect(page.archived_tasks.map(({ task_id }) => task_id)).toEqual(
        cold.archived_tasks.slice(100, 200).map(({ task_id }) => task_id),
      );
      expect(probe.mock.calls.length).toBeLessThan(10);
    } finally {
      probe.mockRestore();
    }
  } finally {
    await f.close();
  }
}, 60_000);
