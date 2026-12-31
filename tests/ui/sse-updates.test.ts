import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as filesystem from "node:fs";
import { existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { Ledger } from "../../src/ledger/store";
import { backgroundObservation } from "./background-observation";
import { fixtureTime, httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { externalWriter, seedApproval, subscribe } from "./sse-fixture";

type Stream = Awaited<ReturnType<typeof subscribe>>;
const changedAt = "2026-01-02T00:00:00.000Z";

async function assertClients(
  f: ReturnType<typeof httpFixture>,
  server: ReturnType<typeof f.start>,
  count: number,
) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const health = await f.json<{ active_sse_clients: number }>(server, "/api/health");
    if (health.active_sse_clients === count) return;
    await Bun.sleep(20);
  }
  throw new Error(`Expected ${count} active SSE subscriptions`);
}

test("H07 shares instance updates, observes independently changed watermarks and releases revoked subscriptions", async () => {
  const f = httpFixture();
  const streams: Stream[] = [];
  const verify = spyOn(Ledger.prototype, "verify");
  const queries = spyOn(Database.prototype, "query");
  const background = backgroundObservation("sql");
  const nativeWatch = filesystem.watch;
  const handles = new Map<filesystem.FSWatcher, string>();
  const watch = spyOn(filesystem, "watch").mockImplementation(((
    ...args: Parameters<typeof filesystem.watch>
  ) => {
    const handle = nativeWatch(...args);
    handles.set(handle, String(args[0]));
    const close = handle.close.bind(handle);
    handle.close = () => {
      handles.delete(handle);
      return close();
    };
    return handle;
  }) as typeof filesystem.watch);
  const ledgerDirs = () => [...handles.values()];
  const nativeClose = Database.prototype.close;
  const readerPaths = new Set<string>();
  const connectionStates: boolean[] = [];
  const readerStates = () => [
    ...connectionStates,
    ...background
      .read<{ filename: string; watcher: boolean; inTransaction: boolean }>("close")
      .filter(({ filename, watcher }) => watcher && readerPaths.has(filename))
      .map(({ inTransaction }) => inTransaction),
  ];
  const queryCalls = () => [
    ...queries.mock.calls,
    ...background
      .read<{ sql: string; filename: string; watcher: boolean }>("sql")
      .filter(({ filename, watcher }) => watcher && readerPaths.has(filename))
      .map(({ sql }) => [sql]),
  ];
  const close = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["close"]>
  ) {
    // The fixture writers stay open until cleanup, after this probe is restored.
    if (readerPaths.has(this.filename)) connectionStates.push(this.inTransaction);
    nativeClose.call(this, ...args);
  });
  try {
    const a = f.workspace("alpha");
    const b = f.workspace("bravo");
    const c = f.workspace("charlie");
    for (const { dbPath } of [a, b, c]) readerPaths.add(dbPath);
    const ledger = a.ledger!;
    ledger.db.run("PRAGMA journal_mode=WAL");
    openTask(ledger, "alpha-task");
    openTask(b.ledger!, "bravo-task");
    openTask(c.ledger!, "charlie-task");
    for (const fixture of [
      { kind: "runbook", id: "rb-fixture", status: "PENDING" },
      { kind: "blocker", id: "b-fixture", status: "OPEN" },
      { kind: "fast_track", id: "ft-fixture", status: "PENDING" },
      { kind: "release", id: "rel-fixture", status: "DRAFT" },
    ] as const)
      seedApproval(ledger, { ...fixture, taskId: "alpha-task" }, fixtureTime);
    f.registry();
    const server = f.start();
    const a1 = await subscribe(server, "alpha");
    const a2 = await subscribe(server, "alpha");
    const b1 = await subscribe(server, "bravo");
    streams.push(a1, a2, b1);
    await a1.next("snapshot.required");
    await a2.next("snapshot.required");
    await b1.next("snapshot.required");
    await assertClients(f, server, 3);
    expect(ledgerDirs().filter((path) => path === dirname(a.dbPath))).toHaveLength(1);
    expect(ledgerDirs().filter((path) => path === dirname(b.dbPath))).toHaveLength(1);
    expect(ledgerDirs()).not.toContain(dirname(c.dbPath));
    expect(ledgerDirs()).toContain(dirname(f.registryPath));
    expect(readerStates()).toEqual([false, false]);

    const approval = async (
      kind: string,
      id: string,
      status: string,
      taskId: string | null = "alpha-task",
    ) => {
      const filter = (data: Record<string, unknown>) => data.kind === kind && data.id === id;
      const left = await a1.next("approval.changed", filter);
      const right = await a2.next("approval.changed", filter);
      expect(left.id).toBe(right.id);
      expect(left.data).toMatchObject({ instance_id: "alpha", kind, id, status, task_id: taskId });
    };
    const run = (sql: string, bindings: string[] = []) =>
      externalWriter(f, a.path, "ledger.db.query(args[0]).run(...args.slice(1));", [sql, ...bindings]);
    const maxEvent = () => ledger.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM events").get()!.id;
    const initialMax = maxEvent();
    const incrementalStart = queryCalls().length;
    const queue = async () =>
      (
        await f.json<{ attention: { id: string; status: string }[] }>(
          server,
          `${instancePath("alpha")}/overview`,
        )
      ).attention;

    externalWriter(
      f,
      a.path,
      `
      const event = ledger.recordDecision({task_id: "alpha-task", key:"live-write", summary:"WAL committed"});
      if (!event.seq) throw new Error("no event committed");
    `,
    );
    for (const stream of [a1, a2]) {
      const update = await stream.next("ledger.milestone");
      expect(update.data).toMatchObject({
        instance_id: "alpha",
        task_id: "alpha-task",
        seq: 2,
        event_type: "DECISION_LOCKED",
        status: null,
        ts: expect.any(String),
      });
    }
    const incrementalSql = queryCalls()
      .slice(incrementalStart)
      .map(([sql]) => sql)
      .filter((sql) => /FROM events\b/.test(sql));
    expect(incrementalSql).toHaveLength(2);
    expect(incrementalSql[0]).toMatch(/MAX\(id\)/);
    expect(incrementalSql[1]).toMatch(/id > \? ORDER BY id LIMIT \?/);
    expect(maxEvent()).toBeGreaterThan(initialMax);
    const stableMax = maxEvent();
    expect(existsSync(a.dbPath + "-wal")).toBe(true);
    expect(await f.json(server, `${taskPath("alpha", "alpha-task")}/events`)).toMatchObject({
      events: [
        expect.objectContaining({ seq: 2, payload: expect.objectContaining({ summary: "WAL committed" }) }),
        expect.objectContaining({ seq: 1 }),
      ],
    });

    // Two committed WAL changes in a single debounce window must converge on the final task state.
    const scans = () =>
      queryCalls().filter(([sql]) => /SELECT COALESCE\(MAX\(id\),0\) AS id FROM events/.test(sql)).length;
    const scansBefore = scans();
    externalWriter(
      f,
      a.path,
      `
      ledger.db.query("UPDATE tasks SET updated_at=? WHERE task_id='alpha-task'").run("2026-01-01T12:00:00.000Z");
      ledger.db.query("UPDATE tasks SET updated_at=? WHERE task_id='alpha-task'").run(args[0]);
    `,
      [changedAt],
    );
    for (const stream of [a1, a2]) {
      const update = await stream.next("snapshot.required", (data) => data.reason === "tasks_changed");
      expect(update.data.instance_id).toBe("alpha");
    }
    expect(scans() - scansBefore).toBe(1);
    expect(
      (await f.json<{ task: { updated_at: string } }>(server, taskPath("alpha", "alpha-task"))).task
        .updated_at,
    ).toBe(changedAt);

    run("UPDATE runbooks SET status='APPROVED', approved_at=? WHERE runbook_id='rb-fixture'", [changedAt]);
    await approval("runbook", "rb-fixture", "APPROVED");
    expect((await queue()).map(({ id }) => id)).not.toContain("rb-fixture");
    run("UPDATE task_blockers SET status='CLOSED', closed_at=? WHERE blocker_id='b-fixture'", [changedAt]);
    await approval("blocker", "b-fixture", "CLOSED");
    expect((await queue()).map(({ id }) => id)).not.toContain("b-fixture");
    run("UPDATE fast_track_envelopes SET updated_at=? WHERE envelope_id='ft-fixture'", [changedAt]);
    await approval("fast_track", "ft-fixture", "PENDING");
    expect((await queue()).find(({ id }) => id === "ft-fixture")).toMatchObject({ ts: changedAt });
    run("UPDATE releases SET updated_at=? WHERE release_id='rel-fixture'", [changedAt]);
    await approval("release", "rel-fixture", "DRAFT", null);
    expect((await queue()).find(({ id }) => id === "rel-fixture")).toMatchObject({
      task_id: null,
      ts: changedAt,
    });
    const fauxToken = "ghp_0123456789ABCDEFGHIJKLMNOPQRSTUV";
    run("UPDATE runbooks SET runbook_id=? WHERE runbook_id='rb-fixture'", [fauxToken]);
    for (const stream of [a1, a2]) {
      const update = await stream.next("approval.changed", (data) => data.kind === "runbook");
      expect(update.data.id).toBe("***");
      expect(update.raw).not.toContain(fauxToken);
    }
    expect(maxEvent()).toBe(stableMax);
    expect(b1.frames.every(({ data }) => data.instance_id === "bravo")).toBe(true);
    expect(scans()).toBeGreaterThan(1);
    expect(verify).toHaveBeenCalledTimes(0);

    // Preserve a clean replacement created by SQLite, then replace the registered main file atomically.
    const replacementRoot = f.workspace("replacement");
    readerPaths.add(replacementRoot.dbPath);
    openTask(replacementRoot.ledger!, "recovered-task");
    replacementRoot.ledger!.db.run("PRAGMA journal_mode=DELETE");
    // The background probe intentionally holds a locking read connection. Checkpoint
    // the fixture writer and retire its sidecars before replacing the database identity.
    a.ledger!.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    a.ledger!.closeDb();
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(a.dbPath + suffix)) renameSync(a.dbPath + suffix, a.dbPath + suffix + ".retired");
    }
    writeFixtureFile(a.dbPath + ".next", "fixture corruption");
    renameSync(a.dbPath + ".next", a.dbPath);
    await Promise.all([a1.next("registry.updated"), a2.next("registry.updated")]);
    await assertClients(f, server, 1);
    const corruptStream = await subscribe(server, "alpha");
    streams.push(corruptStream);
    const corrupt = await corruptStream.next("instance.health", ({ available }) => available === false);
    expect(corrupt.data).toMatchObject({
      instance_id: "alpha",
      available: false,
      reason: expect.any(String),
    });
    renameSync(replacementRoot.dbPath, a.dbPath);
    await corruptStream.next("registry.updated");
    await assertClients(f, server, 1);
    const restoredStream = await subscribe(server, "alpha");
    streams.push(restoredStream);
    const restored = await restoredStream.next("instance.health", ({ available }) => available === true);
    expect(restored.data.instance_id).toBe("alpha");
    expect(
      a1.frames.some(({ event, data }) => event === "ledger.milestone" && data.task_id === "recovered-task"),
    ).toBe(false);
    expect((await f.exchange(server, taskPath("alpha", "recovered-task"))).status).toBe(200);

    const replacementEntries = f.entries.filter(({ id }) => id === "bravo" || id === "replacement");
    f.registry(replacementEntries);
    await Promise.all([restoredStream.next("registry.updated"), b1.next("registry.updated")]);
    await assertClients(f, server, 1);
    expect(ledgerDirs().every((path) => !path.startsWith(a.path))).toBe(true);
    expect(ledgerDirs()).toContain(dirname(b.dbPath));
    expect(
      (await f.json<{ instances: { id: string }[] }>(server, "/api/instances")).instances.map(({ id }) => id),
    ).toEqual(["bravo", "replacement"]);
    expect((await f.exchange(server, taskPath("alpha", "recovered-task"))).status).toBe(404);

    const postUnregister = scans();
    externalWriter(
      f,
      c.path,
      "ledger.recordDecision({task_id:'charlie-task',key:'not-subscribed',summary:'never watched'});",
    );
    await Bun.sleep(325);
    expect(scans()).toBe(postUnregister);
    externalWriter(
      f,
      b.path,
      "ledger.recordDecision({task_id:'bravo-task',key:'still-live',summary:'after alpha unregister'});",
    );
    const bravo = await b1.next("ledger.milestone");
    expect(bravo.data).toMatchObject({ instance_id: "bravo", task_id: "bravo-task", seq: 2 });
    await b1.close();
    await assertClients(f, server, 0);
    expect(
      ledgerDirs().filter(
        (path) => path !== f.root && path !== dirname(f.registryPath) && path !== f.registryPath,
      ),
    ).toEqual([]);
    expect(readerStates().every((inTransaction) => !inTransaction)).toBe(true);
    const idle = scans();
    const idleQueries = queryCalls().length;
    externalWriter(
      f,
      b.path,
      "ledger.recordDecision({task_id:'bravo-task',key:'idle',summary:'no subscribers'});",
    );
    f.registry(f.entries);
    await Bun.sleep(450);
    expect(scans()).toBe(idle);
    expect(queryCalls()).toHaveLength(idleQueries);
    expect(
      ledgerDirs().filter(
        (path) => path !== f.root && path !== dirname(f.registryPath) && path !== f.registryPath,
      ),
    ).toEqual([]);
    expect(await f.json(server, `${taskPath("bravo", "bravo-task")}/events?limit=1`)).toMatchObject({
      events: [expect.objectContaining({ task_id: "bravo-task", seq: 3 })],
    });
    expect(verify).toHaveBeenCalledTimes(0);
    expect(existsSync(f.calls)).toBe(false);
  } finally {
    await Promise.all(streams.map((stream) => stream.close()));
    queries.mockRestore();
    watch.mockRestore();
    close.mockRestore();
    verify.mockRestore();
    await f.close();
    background.restore();
  }
}, 30_000);

test("H08 replays a retained cursor and explicitly invalidates expired and prior-process cursors", async () => {
  const f = httpFixture();
  const streams: Stream[] = [];
  try {
    const a = f.workspace("alpha");
    openTask(a.ledger!, "resume-task");
    f.registry();
    let server = f.start();
    const keeper = await subscribe(server, "alpha");
    const original = await subscribe(server, "alpha");
    streams.push(keeper, original);
    await keeper.next("instance.health");
    const checkpoint = await original.next("snapshot.required");
    await original.close();

    externalWriter(
      f,
      a.path,
      "ledger.recordDecision({task_id:'resume-task',key:'while-away',summary:'retained checkpoint update'});",
    );
    const live = await keeper.next("ledger.milestone");
    const replayed = await subscribe(server, "alpha", checkpoint.id);
    streams.push(replayed);
    const replay = await replayed.next("ledger.milestone");
    expect(replay.id).toBe(live.id);
    expect(replay.data).toEqual(live.data);
    expect(replay.data).toMatchObject({ task_id: "resume-task", seq: 2, instance_id: "alpha" });

    await replayed.close();
    await keeper.close();
    await assertClients(f, server, 0);
    externalWriter(
      f,
      a.path,
      "ledger.recordDecision({task_id:'resume-task',key:'expired',summary:'latest after expiry'});",
    );
    const expired = await subscribe(server, "alpha", replay.id);
    streams.push(expired);
    const expiry = await expired.next("snapshot.required");
    expect(expiry.data).toMatchObject({ instance_id: "alpha", reason: "cursor_unavailable" });
    expect(expiry.id).not.toBe(replay.id);
    const latest = `${taskPath("alpha", "resume-task")}/events?limit=1`;
    expect(await f.json(server, latest)).toMatchObject({
      events: [
        expect.objectContaining({
          seq: 3,
          payload: expect.objectContaining({ summary: "latest after expiry" }),
        }),
      ],
    });

    await expired.close();
    await server.stop(true);
    server = f.start();
    const restarted = await subscribe(server, "alpha", expiry.id);
    streams.push(restarted);
    const refresh = await restarted.next("snapshot.required");
    expect(refresh.data).toMatchObject({ instance_id: "alpha", reason: "cursor_unavailable" });
    expect(refresh.id).not.toBe(expiry.id);
    expect(await f.json(server, latest)).toMatchObject({ events: [expect.objectContaining({ seq: 3 })] });
  } finally {
    await Promise.all(streams.map((stream) => stream.close()));
    await f.close();
  }
}, 15_000);
