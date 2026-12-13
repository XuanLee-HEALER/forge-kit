import { expect, test } from "bun:test";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "../../src/ledger/store";
import type { Attention, Overview, TaskDetail } from "../../ui/src/contracts";
import { fixtureTime, httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { noMarkers } from "./session-fixture";
import { seedApproval } from "./sse-fixture";

/** Compare persisted ledger rows, event chains, frozen files and archives around read-only HTTP calls. */
function snapshot(ledger: Ledger) {
  const tables = ledger.db
    .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
    .all()
    .map(({ name }) => [name, ledger.db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]);
  const workbench = join(ledger.workbenchRoot, ".workbench");
  const files = readdirSync(workbench, { recursive: true, encoding: "utf8" })
    .sort()
    .filter((name) => !name.endsWith("-shm"))
    .map((name) => {
      const path = join(workbench, name);
      return [name, lstatSync(path).isFile() ? readFileSync(path) : null];
    });
  return { tables, files };
}

test("H01 overview filters unique terminal owners while retaining exactly the same approval history", async () => {
  const f = httpFixture();
  try {
    const { ledger, path } = f.workspace("alpha");
    if (!ledger) throw new Error("Fixture ledger missing");
    const active = "open-task";
    const handoff = "handoff-task";
    const closed = "closed-task";
    const cancelled = "cancelled-task";
    const tasks = [active, handoff, closed, cancelled];
    for (const id of tasks) openTask(ledger, id);
    ledger.db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run(handoff);

    const scope = join(path, ".workbench/specs", active, "scope.md");
    writeFixtureFile(scope, "Fixture scope\n\n## Assumptions & Missing Inputs\n- NONE\n");
    const { freeze_seq } = ledger.freezeSpec({ task_id: active, locked_test_globs: [] }).spec;
    writeFixtureFile(scope, "Deliberate drift after freezing\n");

    const stamp = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
    const setUpdated = (id: string, second: number) =>
      ledger.db.query("UPDATE tasks SET updated_at=? WHERE task_id=?").run(stamp(second), id);
    for (const [index, id] of tasks.entries()) setUpdated(id, 10 + index);
    const linkRelease = (id: string, owners: string[], runbook?: string) => {
      for (const [index, owner] of owners.entries()) {
        ledger.db
          .query(`INSERT INTO release_items(release_id,task_id,repo,branch,base_branch,pr_number,pr_url,
                   expected_head_sha,ledger_tip,status,merge_order)
                   VALUES (?, ?, '.', 'fixture', 'main', ?, 'https://example.invalid/pr/1', ?, ?, 'PENDING', ?)`)
          .run(id, owner, index + 1, "a".repeat(40), ledger.getTask(owner)!.tip_hash, index);
      }
      if (runbook) ledger.db.query("UPDATE releases SET runbook_id=? WHERE release_id=?").run(runbook, id);
    };
    const setActionOwners = (id: string, owners: string[]) =>
      ledger.db
        .query("UPDATE runbooks SET actions_json=? WHERE runbook_id=?")
        .run(JSON.stringify({ task_ids: owners }), id);
    const kinds = [
      ["blocker", "OPEN"],
      ["fast_track", "PENDING"],
      ["release", "DRAFT"],
      ["runbook", "PENDING"],
    ] as const;
    for (const id of tasks) {
      for (const [kind, status] of kinds) {
        const item = `${id}-${kind}`;
        seedApproval(ledger, { kind, status, id: item, taskId: id }, fixtureTime);
        if (kind === "release") linkRelease(item, [id]);
      }
    }
    // A duplicate owner across all three sources is still a single owner.
    setActionOwners(`${closed}-runbook`, [closed, closed]);
    ledger.db
      .query("UPDATE releases SET runbook_id=? WHERE release_id=?")
      .run(`${closed}-runbook`, `${closed}-release`);

    const runbook = (id: string, taskId: string, status: "PENDING" | "REVOKED" = "PENDING") =>
      seedApproval(ledger, { kind: "runbook", id, taskId, status }, stamp(4));
    runbook("shared-by-actions", closed);
    setActionOwners("shared-by-actions", [active]);
    runbook("shared-by-release", closed);
    seedApproval(
      ledger,
      { kind: "release", id: "shared-terminal-release", taskId: closed, status: "DRAFT" },
      stamp(5),
    );
    linkRelease("shared-terminal-release", [closed, cancelled], "shared-by-release");
    runbook("unassigned-runbook", closed);
    ledger.db
      .query("UPDATE runbooks SET task_id=NULL, actions_json='bad fixture json' WHERE runbook_id=?")
      .run("unassigned-runbook");
    seedApproval(
      ledger,
      { kind: "release", id: "unassigned-release", taskId: closed, status: "DRAFT" },
      stamp(5),
    );
    runbook("revoked", closed, "REVOKED");
    ledger.db.query("UPDATE runbooks SET revoked_at=? WHERE runbook_id='revoked'").run(stamp(7));
    seedApproval(ledger, { kind: "blocker", id: "resolved", taskId: closed, status: "CLOSED" }, stamp(1));
    ledger.db.query("UPDATE task_blockers SET closed_at=? WHERE blocker_id='resolved'").run(stamp(8));
    const marker = "fixture-history-label";
    ledger.db
      .query("UPDATE runbooks SET title=? WHERE runbook_id=?")
      .run(JSON.stringify({ contact_email: marker }), "shared-by-actions");

    f.registry();
    const server = f.start();
    const overview = () => f.json<Overview>(server, `${instancePath("alpha")}/overview`);
    const detail = (id: string) => f.json<TaskDetail>(server, taskPath("alpha", id));
    const lists = (rows: Overview["archived_tasks"]) => rows.map(({ task_id, status }) => [task_id, status]);
    const before = snapshot(ledger);
    const baseline = await overview();
    expect((await overview()).attention).toEqual(baseline.attention);
    expect(lists(baseline.active_tasks)).toEqual([
      [cancelled, "OPEN"],
      [closed, "OPEN"],
      [handoff, "HANDED_OFF"],
      [active, "OPEN"],
    ]);
    expect(baseline.archived_tasks).toEqual([]);
    const approvalHistory = await Promise.all(tasks.map(async (id) => (await detail(id)).approvals));
    expect(snapshot(ledger)).toEqual(before);

    const terminalIds = new Set([closed, cancelled].flatMap((id) => kinds.map(([kind]) => `${id}-${kind}`)));
    for (const id of terminalIds) expect(baseline.attention.some((item) => item.id === id)).toBe(true);
    expect(baseline.attention.filter((item) => item.task_id === null)).toEqual([
      {
        kind: "release",
        id: "shared-terminal-release",
        task_id: null,
        status: "DRAFT",
        title: "shared-terminal-release",
        ts: stamp(5),
      },
      {
        kind: "release",
        id: "unassigned-release",
        task_id: null,
        status: "DRAFT",
        title: "unassigned-release",
        ts: stamp(5),
      },
      {
        kind: "runbook",
        id: "shared-by-actions",
        task_id: null,
        status: "PENDING",
        title: '{"contact_email":"***"}',
        ts: stamp(4),
      },
      {
        kind: "runbook",
        id: "shared-by-release",
        task_id: null,
        status: "PENDING",
        title: "shared-by-release",
        ts: stamp(4),
      },
      {
        kind: "runbook",
        id: "unassigned-runbook",
        task_id: null,
        status: "PENDING",
        title: "unassigned-runbook",
        ts: stamp(4),
      },
    ]);
    expect(baseline.attention[0]).toEqual({
      kind: "spec_drift",
      id: `${active}:${freeze_seq}`,
      task_id: active,
      status: "DRIFTED",
      title: "Frozen specification or locked tests drifted",
      ts: stamp(10),
    });
    noMarkers(JSON.stringify(baseline), [marker]);

    const { archivePath } = ledger.closeTask({
      task_id: closed,
      forceIncomplete: true,
      forceReason: "Fixture force close",
    });
    expect(archivePath).not.toBeNull();
    ledger.cancelTask({ task_id: cancelled, reason: "Fixture cancellation" });
    setUpdated(closed, 21);
    setUpdated(cancelled, 20);
    const afterFixtureWrites = snapshot(ledger);
    const after = await overview();
    expect(lists(after.active_tasks)).toEqual([
      [handoff, "HANDED_OFF"],
      [active, "OPEN"],
    ]);
    expect(lists(after.archived_tasks)).toEqual([
      [closed, "CLOSED"],
      [cancelled, "CANCELLED"],
    ]);
    expect(after.attention).toEqual(baseline.attention.filter(({ id }) => !terminalIds.has(id)));
    expect(
      after.attention.filter((item) => item.task_id === active || item.task_id === handoff),
    ).toHaveLength(9);

    const historyIds = (history: Attention[]) => history.map(({ id }) => id);
    const histories = await Promise.all(tasks.map(async (id) => (await detail(id)).approvals));
    expect(histories).toEqual(approvalHistory);
    expect(historyIds(histories[2])).toEqual([
      "resolved",
      "revoked",
      "shared-terminal-release",
      "shared-by-actions",
      "shared-by-release",
      ...kinds.map(([kind]) => `${closed}-${kind}`),
    ]);
    expect(historyIds(histories[3])).toEqual([
      "shared-terminal-release",
      "shared-by-release",
      ...kinds.map(([kind]) => `${cancelled}-${kind}`),
    ]);
    expect(histories[2].slice(0, 2)).toEqual([
      { kind: "blocker", id: "resolved", task_id: closed, status: "CLOSED", title: "resolved", ts: stamp(8) },
      { kind: "runbook", id: "revoked", task_id: closed, status: "REVOKED", title: "revoked", ts: stamp(7) },
    ]);
    expect(historyIds(histories[0])).toContain("shared-by-actions");
    noMarkers(JSON.stringify(histories), [marker]);
    expect(snapshot(ledger)).toEqual(afterFixtureWrites);
  } finally {
    await f.close();
  }
});
