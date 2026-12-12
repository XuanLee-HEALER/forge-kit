import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { Ledger } from "../../src/ledger/store";
import { httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";

type Failure = { error: { code: string; message: string; retryable: boolean } };

/** Capture every persistent table, schema object, file and ledger byte for the read-only comparison. */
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
    files: readdirSync(dirname(ledger.dbPath)).sort(),
    bytes: readFileSync(ledger.dbPath),
  };
}

test("H02 reads snapshots with no persistent writes, migrations, background verification or workbench actions", async () => {
  const f = httpFixture();
  const verify = spyOn(Ledger.prototype, "verify");
  const close = Ledger.prototype.closeDb;
  let probeRoot = "";
  const readConnections: { inTransaction: boolean; timeout: number; readonly: boolean }[] = [];
  const closeProbe = spyOn(Ledger.prototype, "closeDb").mockImplementation(function (this: Ledger) {
    try {
      if (this.workbenchRoot !== probeRoot) return;
      let readonly = false;
      try {
        // A write with no changed rows still needs a write-capable SQLite connection.
        this.db.query("UPDATE tasks SET title=title WHERE 0").run();
      } catch (error) {
        readonly = expectSQLiteReadonly(error);
      }
      const timeout = this.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout;
      readConnections.push({ inTransaction: this.db.inTransaction, timeout, readonly });
    } finally {
      close.call(this);
    }
  });
  let blocker: Database | undefined;
  try {
    const a = f.workspace("alpha");
    probeRoot = a.path;
    const missing = f.workspace("missing", { missing: true });
    const corrupt = f.workspace("corrupt", { missing: true });
    const incompat = f.workspace("incompatible", { missing: true });
    const busy = f.workspace("busy");
    const corruptBytes = Buffer.from("This ledger was deliberately made unreadable by the isolated fixture.");
    writeFixtureFile(corrupt.dbPath, corruptBytes);
    writeFixtureFile(incompat.dbPath, "");
    const old = new Database(incompat.dbPath);
    old.exec(
      "PRAGMA user_version=1; CREATE TABLE old_tasks(value TEXT); INSERT INTO old_tasks VALUES ('kept')",
    );
    old.close();
    a.ledger!.db.exec("PRAGMA journal_mode=DELETE");
    busy.ledger!.db.exec("PRAGMA journal_mode=DELETE");
    const { task } = a.ledger!.openTask({
      task_id: "legacy-task",
      title: "Readable legacy workflow",
      workflow_version: "0.4",
      depth: "targeted",
      endpoint: "local",
    });
    openTask(busy.ledger!, "busy-task");
    const before = ledgerSnapshot(a.ledger!);
    const oldBytes = readFileSync(incompat.dbPath);
    f.registry();
    const server = f.start();
    const route = taskPath("alpha", task.task_id);

    for (const path of [`${instancePath("alpha")}/overview`, route, `${route}/events`]) {
      const result = await f.exchange(server, path);
      expect(result.status, path).toBe(200);
      expect(result.body).toContain(task.task_id);
    }
    expect(verify).toHaveBeenCalledTimes(0);
    expect(await f.json(server, `${route}/verify-chain`)).toEqual({
      ok: true,
      checked_tasks: 1,
      checked_events: 1,
      errors: [],
    });
    expect(verify.mock.calls).toEqual([[task.task_id]]);
    expect(readConnections.length).toBeGreaterThanOrEqual(4);
    for (const read of readConnections)
      expect(read).toEqual({ inTransaction: false, timeout: 2000, readonly: true });
    expect(ledgerSnapshot(a.ledger!)).toEqual(before);

    for (const [id, code] of [
      ["missing", "ledger_missing"],
      ["corrupt", "ledger_unavailable"],
      ["incompatible", "ledger_incompatible"],
    ]) {
      const bad = await f.json<Failure>(server, `${instancePath(id)}/overview`, 503);
      expect(bad.error).toMatchObject({ code, retryable: true, message: expect.stringMatching(/retry/i) });
      expect((await f.exchange(server, `${instancePath("alpha")}/overview`)).status).toBe(200);
    }
    expect(existsSync(missing.dbPath)).toBe(false);
    expect(readFileSync(corrupt.dbPath)).toEqual(corruptBytes);
    expect(readFileSync(incompat.dbPath)).toEqual(oldBytes);

    blocker = new Database(busy.dbPath);
    blocker.exec("BEGIN EXCLUSIVE");
    const locked = await f.json<Failure>(server, `${instancePath("busy")}/overview`, 503);
    expect(locked.error).toMatchObject({
      code: "ledger_busy",
      retryable: true,
      message: expect.stringMatching(/retry/i),
    });
    blocker.exec("ROLLBACK");
    expect((await f.exchange(server, `${instancePath("busy")}/overview`)).status).toBe(200);
    expect((await f.exchange(server, `${instancePath("alpha")}/overview`)).status).toBe(200);
    expect(verify.mock.calls).toEqual([[task.task_id]]);
    expect(existsSync(f.calls)).toBe(false);
  } finally {
    blocker?.close();
    closeProbe.mockRestore();
    verify.mockRestore();
    await f.close();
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
