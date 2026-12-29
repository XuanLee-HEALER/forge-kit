import { expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { executorFixture } from "../helpers/executor";

import { pruneTaskRuns } from "../../src/ledger/task-lifecycle/task-runs";

const f = executorFixture("0.5");

test("run retention keeps active and recent runs and preserves closed task evidence", () => {
  const wb = join(f.root, ".workbench");
  appendFileSync(join(wb, "workbench.yaml"), "\nledger: {retention_days: 10}\n");
  function cli(...args: string[]) {
    const result = f.cli("ledger", args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  }
  for (const id of ["expired", "closed", "abandoned", "recent", "task"]) {
    if (id !== "task")
      cli(
        "open",
        "--id",
        id,
        "--title",
        id,
        "--endpoint",
        "local",
        "--depth",
        "targeted",
        "--repo",
        "service",
        "--branch",
        id,
        "--base",
        f.head,
        "--head",
        f.head,
      );
    const specs = join(wb, "specs", id);
    const runs = join(wb, "runs", id);
    mkdirSync(specs, { recursive: true });
    mkdirSync(runs, { recursive: true });
    writeFileSync(join(specs, "scope.md"), "Check task runs\n\n## Assumptions & Missing Inputs\n- NONE\n");
    if (id === "task") {
      const misplaced = join(specs, "stage.log");
      writeFileSync(misplaced, id);
      const blocked = f.cli("ledger", ["freeze", id]);
      expect(blocked.exitCode).not.toBe(0);
      expect(blocked.stderr.toString()).toContain("stage.log");
      renameSync(misplaced, join(runs, "stage.log"));
    } else {
      writeFileSync(join(runs, "stage.log"), id);
    }
    cli("freeze", id);
    if (id === "closed")
      f.ledger.closeTask({ task_id: id, archive: false, forceIncomplete: true, forceReason: "fixture" });
    else if (id === "abandoned") cli("abandon", id, "--reason", "fixture completed");
    else if (id !== "task") cli("cancel", id, "--reason", "fixture completed");
    expect(readdirSync(specs)).toEqual(["scope.md"]);
  }
  // Age only the terminal timestamp in this private fixture, preserving the event chain.
  f.ledger.db
    .query("UPDATE tasks SET closed_at=? WHERE task_id IN (?,?,?)")
    .run("2000-01-01T00:00:00.000Z", "expired", "closed", "abandoned");
  const snapshot = () => ({
    tasks: f.ledger.db.query("SELECT * FROM tasks ORDER BY task_id").all(),
    events: f.ledger.db.query("SELECT * FROM events ORDER BY id").all(),
  });
  const before = snapshot();
  mkdirSync(join(wb, "runs/unknown"));
  writeFileSync(join(wb, "runs/unknown/stage.log"), "unknown");
  symlinkSync(join(wb, "runs/unknown"), join(wb, "runs/linked"));
  const expected = ["abandoned", "closed", "expired"];
  const preview = JSON.parse(cli("prune", "--runs-only"));
  expect(preview.candidates.sort()).toEqual(expected);
  expect(preview.deleted).toEqual([]);
  for (const id of expected) expect(readFileSync(join(wb, "runs", id, "stage.log"), "utf8")).toBe(id);
  expect(snapshot()).toEqual(before);
  const applied = JSON.parse(cli("prune", "--runs-only", "--apply"));
  expect(applied.candidates.sort()).toEqual(expected);
  expect(applied.deleted.sort()).toEqual(expected);
  for (const id of expected) expect(existsSync(join(wb, "runs", id))).toBe(false);
  expect(readFileSync(join(wb, "runs/linked/stage.log"), "utf8")).toBe("unknown");
  expect(snapshot()).toEqual(before);
  for (const id of ["recent", "task"])
    expect(readFileSync(join(wb, "runs", id, "stage.log"), "utf8")).toBe(id);
  expect(readFileSync(join(wb, "specs/expired/scope.md"), "utf8")).toBe(
    "Check task runs\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  expect(snapshot()).toEqual(before);
  cli("verify", "--task", "expired");
});

test("runs-only rechecks terminal task identity before deleting changed output", () => {
  const id = "abandoned";
  f.ledger.openTask({ task_id: id, title: id, endpoint: "investigation", depth: "targeted" });
  f.ledger.abandonTask({ task_id: id, reason: "fixture" });
  f.ledger.db.query("UPDATE tasks SET closed_at=? WHERE task_id=?").run("2000-01-01", id);
  const directory = join(f.root, ".workbench/runs", id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "report.md"), "original");
  expect(pruneTaskRuns(f.ledger, 10, false)).toMatchObject({ candidates: [id], deleted: [] });
  const read = f.ledger.getTask.bind(f.ledger);
  let calls = 0;
  f.ledger.getTask = (task) => {
    if (task === id && ++calls === 2) {
      renameSync(directory, directory + "-original");
      mkdirSync(directory);
      writeFileSync(join(directory, "report.md"), "replacement");
    }
    return read(task);
  };
  try {
    expect(pruneTaskRuns(f.ledger, 10, true)).toMatchObject({ candidates: [id], deleted: [] });
    expect(readFileSync(join(directory, "report.md"), "utf8")).toBe("replacement");
    expect(readFileSync(join(directory + "-original", "report.md"), "utf8")).toBe("original");
  } finally {
    f.ledger.getTask = read;
  }
  renameSync(directory, directory + "-replacement");
  renameSync(directory + "-original", directory);
  expect(pruneTaskRuns(f.ledger, 10, true)).toMatchObject({ candidates: [id], deleted: [id] });
  expect(existsSync(directory)).toBe(false);
  expect(readFileSync(join(directory + "-replacement", "report.md"), "utf8")).toBe("replacement");
});
