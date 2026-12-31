import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import * as chain from "../../src/ledger/base/chain-check";
import type { Ledger } from "../../src/ledger/store";
import type { Overview, StageId, TaskDetail } from "../../ui/src/contracts";
import { backgroundObservation } from "./background-observation";
import { httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";

type Failure = { error: { code: string; message: string; retryable: boolean } };

/** Include directory entries and file bytes so a new sidecar or an archive rewrite changes the snapshot. */
function fileSnapshot(directory: string) {
  return readdirSync(directory, { encoding: "utf8", recursive: true })
    .sort()
    .map((name) => {
      const path = join(directory, name);
      const stat = lstatSync(path);
      return { name, mode: stat.mode, bytes: stat.isFile() ? readFileSync(path) : null };
    });
}

/** Capture the schema, table rows (including the event chain), ledger files and instance records. */
function ledgerSnapshot(ledger: Ledger) {
  const schema = ledger.db
    .query<{ type: string; name: string; sql: string | null }, []>(
      "SELECT type,name,sql FROM sqlite_schema ORDER BY type,name",
    )
    .all();
  return {
    schema,
    tables: schema
      .filter(({ type }) => type === "table")
      .map(({ name }) => [name, ledger.db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]),
    files: fileSnapshot(join(ledger.workbenchRoot, ".workbench")),
  };
}

test("H02 / T09 reads current and historical snapshots without writes, migrations or workbench actions", async () => {
  const f = httpFixture();
  const background = backgroundObservation("sql");
  const verify = spyOn(chain, "verify");
  const verifyCalls = () => [...verify.mock.calls.map(([, id]) => id), ...background.read<string>("verify")];
  const close = Database.prototype.close;
  let probePath = "";
  const readConnections: { inTransaction: boolean; timeout: number; readonly: boolean }[] = [];
  const closeProbe = spyOn(Database.prototype, "close").mockImplementation(function (this: Database) {
    try {
      if (this.filename !== probePath) return;
      let readonly = false;
      try {
        // A write with no changed rows still needs a write-capable SQLite connection.
        this.query("UPDATE tasks SET title=title WHERE 0").run();
      } catch (error) {
        readonly = expectSQLiteReadonly(error);
      }
      const timeout = this.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout;
      readConnections.push({ inTransaction: this.inTransaction, timeout, readonly });
    } finally {
      close.call(this);
    }
  });
  let blocker: Database | undefined;
  try {
    const a = f.workspace("alpha");
    probePath = a.dbPath;
    const missing = f.workspace("missing", { missing: true });
    const corrupt = f.workspace("corrupt", { missing: true });
    const incompat = f.workspace("incompatible", { missing: true });
    const busy = f.workspace("busy");
    const corruptBytes = Buffer.from("This ledger was deliberately made unreadable by the isolated fixture.");
    writeFixtureFile(corrupt.dbPath, corruptBytes);
    writeFixtureFile(incompat.dbPath, "");
    const old = new Database(incompat.dbPath);
    old.run(
      "PRAGMA user_version=1; CREATE TABLE old_tasks(value TEXT); INSERT INTO old_tasks VALUES ('kept')",
    );
    old.close();
    a.ledger!.db.run("PRAGMA journal_mode=DELETE");
    busy.ledger!.db.run("PRAGMA journal_mode=DELETE");
    const { task } = a.ledger!.openTask({
      task_id: "legacy-task",
      title: "Readable legacy workflow",
      workflow_version: "0.4",
      depth: "targeted",
      endpoint: "local",
    });
    const current = openTask(a.ledger!, "current-task", "Current workflow").task;
    const historical = a.ledger!.openTask({
      task_id: "archived-task",
      title: "Archived legacy workflow",
      workflow_version: "0.4",
      depth: "targeted",
      endpoint: "investigation",
    }).task;
    const { task: archived, archivePath } = a.ledger!.closeTask({ task_id: historical.task_id });
    expect(archivePath).not.toBeNull();
    expect(readFileSync(archivePath!, "utf8")).toContain(archived.title);
    openTask(busy.ledger!, "busy-task");
    const before = ledgerSnapshot(a.ledger!);
    const incompatibleFiles = fileSnapshot(dirname(incompat.dbPath));
    f.registry();
    const registryBytes = readFileSync(f.registryPath);
    const server = f.start();
    const route = taskPath("alpha", task.task_id);
    const overviewRoute = `${instancePath("alpha")}/overview`;
    const ids: StageId[] = ["spec", "review", "verify", "ship"];

    for (const path of [overviewRoute, route, `${route}/events`]) {
      const result = await f.exchange(server, path);
      expect(result.status, path).toBe(200);
      expect(result.body).toContain(task.task_id);
    }
    for (let read = 0; read < 3; read++) {
      const overview = await f.json<Overview>(server, overviewRoute);
      expect(overview.active_tasks.map(({ task_id }) => task_id).sort()).toEqual(
        [task.task_id, current.task_id].sort(),
      );
      expect(overview.archived_tasks).toEqual([
        expect.objectContaining({ task_id: archived.task_id, status: "CLOSED" }),
      ]);
      expect(overview.archived_tasks[0].stages?.map(({ id }) => id)).toEqual(ids);
      for (const row of overview.active_tasks) expect(row.stages.map(({ id }) => id)).toEqual(ids);
      for (const row of [current, archived]) {
        const detail = await f.json<TaskDetail>(server, taskPath("alpha", row.task_id));
        expect(detail.task).toMatchObject({
          task_id: row.task_id,
          title: row.title,
          status: row.status,
        });
        expect(detail.stages.map(({ id }) => id)).toEqual(ids);
      }
    }
    expect(verifyCalls()).toEqual([]);
    expect(await f.json(server, `${route}/verify-chain`)).toEqual({
      ok: true,
      checked_tasks: 1,
      checked_events: 1,
      errors: [],
    });
    expect(
      verifyCalls(),
      JSON.stringify({ main: verify.mock.calls.length, child: background.read<string>("verify") }),
    ).toEqual([task.task_id]);
    const connections = [
      ...readConnections,
      ...background
        .read<{
          filename: string;
          watcher: boolean;
          inTransaction: boolean;
          timeout: number;
          readonly: boolean;
        }>("close")
        .filter(({ filename }) => filename === probePath)
        .map(({ filename: _, watcher: _watcher, ...read }) => read),
    ];
    expect(connections.length).toBeGreaterThanOrEqual(4);
    for (const read of connections)
      expect(read).toEqual({ inTransaction: false, timeout: 2000, readonly: true });
    expect(ledgerSnapshot(a.ledger!)).toEqual(before);

    for (const [id, code] of [
      ["missing", "ledger_missing"],
      ["corrupt", "ledger_unavailable"],
      ["incompatible", "ledger_incompatible"],
    ]) {
      for (const path of [
        `${instancePath(id)}/overview`,
        taskPath(id, task.task_id),
        taskPath(id, task.task_id) + "/cost",
      ]) {
        const bad = await f.json<Failure>(server, path, 503);
        expect(bad.error).toMatchObject({ code, retryable: true, message: expect.stringMatching(/retry/i) });
      }
      expect((await f.exchange(server, overviewRoute)).status).toBe(200);
    }
    expect(existsSync(missing.dbPath)).toBe(false);
    expect(readFileSync(corrupt.dbPath)).toEqual(corruptBytes);
    expect(fileSnapshot(dirname(incompat.dbPath))).toEqual(incompatibleFiles);

    blocker = new Database(busy.dbPath);
    blocker.run("BEGIN EXCLUSIVE");
    const locked = await f.json<Failure>(server, `${instancePath("busy")}/overview`, 503);
    expect(locked.error).toMatchObject({
      code: "ledger_busy",
      retryable: true,
      message: expect.stringMatching(/retry/i),
    });
    blocker.run("ROLLBACK");
    expect((await f.exchange(server, `${instancePath("busy")}/overview`)).status).toBe(200);
    expect((await f.exchange(server, overviewRoute)).status).toBe(200);
    expect(verifyCalls()).toEqual([task.task_id]);
    expect(existsSync(f.calls)).toBe(false);
    expect(ledgerSnapshot(a.ledger!)).toEqual(before);
    expect(readFileSync(f.registryPath)).toEqual(registryBytes);
  } finally {
    blocker?.close();
    closeProbe.mockRestore();
    verify.mockRestore();
    await f.close();
    background.restore();
  }
}, 10_000);

function expectSQLiteReadonly(error: unknown): boolean {
  return /^SQLITE_READONLY/.test((error as { code?: string }).code ?? "");
}

test("H06 pages exact task history, intersects FTS with type, and verifies without repair", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    const ledger = a.ledger!;
    const taskId = "paged-task";
    const expected = [openTask(ledger, taskId).event.seq];
    const found: number[] = [];
    const unrelated = "noise-task";
    openTask(ledger, unrelated);
    for (let index = 0; index < 109; index++) {
      const event = ledger.recordDecision({
        task_id: taskId,
        key: `decision-${index}`,
        summary: index === 8 || index === 92 ? "orchidnebula" : "generic text",
        ...(index === 92 ? { supersedes_seq: found[0] } : {}),
      });
      expected.unshift(event.seq);
      if (index === 8) found.push(event.seq);
    }
    ledger.recordDecision({ task_id: unrelated, key: "noise", summary: "orchidnebula" });
    f.registry();
    const server = f.start();
    const route = taskPath("alpha", taskId);
    type Page = {
      events: { seq: number; task_id: string; event_type: string; payload: unknown }[];
      next_cursor: number | null;
    };
    const received: number[] = [];
    let cursor: number | null = null;
    for (const size of [50, 50, 10]) {
      const page: Page = await f.json<Page>(
        server,
        `${route}/events${cursor === null ? "" : `?cursor=${cursor}`}`,
      );
      expect(page.events).toHaveLength(size);
      expect(new Set(page.events.map(({ task_id }) => task_id))).toEqual(new Set([taskId]));
      received.push(...page.events.map(({ seq }) => seq));
      cursor = page.next_cursor;
      expect(cursor).toBe(size === 50 ? page.events.at(-1)!.seq : null);
    }
    expect(received).toEqual(expected);
    const both = await f.json<Page>(server, `${route}/events?q=orchidnebula`);
    expect(both.events).toHaveLength(2);
    expect(new Set(both.events.map(({ event_type }) => event_type))).toEqual(
      new Set(["DECISION_LOCKED", "DECISION_SUPERSEDED"]),
    );
    const filter = `${route}/events?q=orchidnebula&type=DECISION_LOCKED`;
    expect((await f.json<Page>(server, filter)).events.map(({ seq }) => seq)).toEqual(found);
    const bad = await f.json<Failure>(server, `${route}/events?q=%22open-quote`, 400);
    expect(bad.error.message).toMatch(/search|parameters/i);
    expect((await f.json<Page>(server, filter)).events[0].payload).toMatchObject({ summary: "orchidnebula" });
    expect(await f.json(server, `${route}/verify-chain`)).toEqual({
      ok: true,
      checked_tasks: 1,
      checked_events: expected.length,
      errors: [],
    });
    ledger.db.query("UPDATE tasks SET tip_hash='fixture-corrupt-tip' WHERE task_id=?").run(taskId);
    const failed = await f.json<{
      ok: boolean;
      checked_tasks: number;
      checked_events: number;
      errors: string[];
    }>(server, `${route}/verify-chain`);
    expect(failed).toMatchObject({ ok: false, checked_tasks: 1, checked_events: expected.length });
    expect(failed.errors.join(" ")).toMatch(/tip_hash|tip hash/i);
    expect(ledger.getTask(taskId)?.tip_hash).toBe("fixture-corrupt-tip");
    f.workspace("broken", { missing: true });
    f.registry();
    const unavailable = await f.json<Failure>(server, `${taskPath("broken", taskId)}/verify-chain`, 503);
    expect(unavailable.error).toMatchObject({ code: "ledger_missing", retryable: true });
  } finally {
    await f.close();
  }
});
