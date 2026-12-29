import { expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");

for (const mode of ["--runs-only", "--before"] as const) {
  test(`prune ${mode} respects physical runs ownership across case-variant task IDs`, () => {
    const wb = join(f.root, ".workbench");
    appendFileSync(join(wb, "workbench.yaml"), "\nledger: {retention_days: 10}\n");
    const old = "case";
    const active = "CASE";
    const independent = "independent";
    const runs = (id: string) => join(wb, "runs", id);
    const audit = (id: string) => join(wb, "audit", id);
    mkdirSync(join(wb, "audit"), { mode: 0o700 });
    const create = (id: string, report: string, terminal: boolean) => {
      f.ledger.openTask({ task_id: id, title: id, endpoint: "investigation", depth: "targeted" });
      mkdirSync(runs(id), { recursive: true });
      writeFileSync(join(runs(id), report), id);
      if (terminal) {
        f.ledger.abandonTask({ task_id: id, reason: "fixture completed" });
        f.ledger.db.query("UPDATE tasks SET closed_at=? WHERE task_id=?").run("2000-01-01", id);
        mkdirSync(audit(id), { mode: 0o700 });
        writeFileSync(join(audit(id), "summary.md"), id, { mode: 0o600 });
      }
    };
    create(old, "expired.log", true);
    create(active, "active.log", false);
    create(independent, "expired.log", true);

    const oldStat = lstatSync(runs(old));
    const openStat = lstatSync(runs(active));
    // Exercise the actual filesystem identity, including distinct directories on case-sensitive volumes.
    const shared = oldStat.dev === openStat.dev && oldStat.ino === openStat.ino;
    const eligible = shared ? [independent] : [old, independent];
    const snapshot = (id: string) => ({
      task: f.ledger.getTask(id),
      events: f.ledger.getTaskEvents(id),
    });
    const oldBefore = snapshot(old);
    const activeBefore = snapshot(active);
    const independentBefore = snapshot(independent);
    const prune = (apply = false) => {
      const args = mode === "--before" ? [mode, "10"] : [mode];
      const result = f.cli("ledger", ["prune", ...args, ...(apply ? ["--apply"] : [])]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return JSON.parse(result.stdout.toString()) as { candidates: string[]; deleted: string[] };
    };
    const expectOldEvidence = () => {
      expect(readFileSync(join(runs(old), "expired.log"), "utf8")).toBe(old);
      expect(readFileSync(join(audit(old), "summary.md"), "utf8")).toBe(old);
      expect(snapshot(old)).toEqual(oldBefore);
    };

    const preview = prune();
    expect(preview.candidates.sort()).toEqual(eligible.sort());
    expect(preview.deleted).toEqual([]);
    expectOldEvidence();
    expect(readFileSync(join(runs(active), "active.log"), "utf8")).toBe(active);
    expect(readFileSync(join(runs(independent), "expired.log"), "utf8")).toBe(independent);
    expect(readFileSync(join(audit(independent), "summary.md"), "utf8")).toBe(independent);
    expect(snapshot(active)).toEqual(activeBefore);
    expect(snapshot(independent)).toEqual(independentBefore);

    const applied = prune(true);
    expect(applied.candidates.sort()).toEqual(eligible);
    expect(applied.deleted.sort()).toEqual(eligible);
    expect(readFileSync(join(runs(active), "active.log"), "utf8")).toBe(active);
    expect(snapshot(active)).toEqual(activeBefore);
    for (const id of eligible) {
      expect(existsSync(runs(id))).toBe(false);
      if (mode === "--runs-only") {
        expect(snapshot(id)).toEqual(id === old ? oldBefore : independentBefore);
        expect(readFileSync(join(audit(id), "summary.md"), "utf8")).toBe(id);
      } else {
        expect(f.ledger.getTask(id)).toBeNull();
        expect(f.ledger.getTaskEvents(id)).toEqual([]);
        expect(existsSync(audit(id))).toBe(false);
      }
    }

    if (shared) {
      expectOldEvidence();
      // Resolve the fixture's ambiguity while keeping the active report safe. No public
      // task-rename operation exists; remove only the conflicting owner in this private database.
      const recovered = join(f.root, "recovered-active.log");
      renameSync(join(runs(active), "active.log"), recovered);
      expect(f.ledger.db.query("DELETE FROM tasks WHERE task_id=?").run(active).changes).toBe(1);
      expect(prune()).toMatchObject({ candidates: [old], deleted: [] });
      expectOldEvidence();
      expect(prune(true)).toMatchObject({ candidates: [old], deleted: [old] });
      expect(existsSync(runs(old))).toBe(false);
      expect(readFileSync(recovered, "utf8")).toBe(active);
      if (mode === "--runs-only") {
        expect(snapshot(old)).toEqual(oldBefore);
        expect(readFileSync(join(audit(old), "summary.md"), "utf8")).toBe(old);
      } else {
        expect(f.ledger.getTask(old)).toBeNull();
        expect(f.ledger.getTaskEvents(old)).toEqual([]);
        expect(existsSync(audit(old))).toBe(false);
      }
    }
    expect(prune(true)).toMatchObject({ candidates: [], deleted: [] });
  });
}
