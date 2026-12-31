import { expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReadModel } from "../../src/ui/read-model/model";
import { Scheduler } from "../../src/ui/read-model/scheduler";
import { httpFixture, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";
import { encodeRecord, rolloutBody, taskWithSession, timestamp, toolCall, turn } from "./session-fixture";
import { subscribe } from "./sse-fixture";

async function until(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for " + label);
    await Bun.sleep(15);
  }
}

test("C03 reconnect with an active second tab waits for current session authorization before replay", async () => {
  const f = httpFixture();
  const sessions = join(f.root, "codex", "sessions");
  const oldSessions = process.env.FORGE_CODEX_SESSIONS_DIR;
  process.env.FORGE_CODEX_SESSIONS_DIR = sessions;
  const task = "shared-task";
  const session = "fixture-session";
  const source = join(sessions, "2026/01/01/rollout-fixture-session.jsonl");
  const barrier = Promise.withResolvers<void>();
  let blocked = false;
  let reads = 0;
  const run = ReadModel.prototype.run;
  const intercept = spyOn(ReadModel.prototype, "run").mockImplementation(async function (
    this: ReadModel,
    bound,
    resource,
    params,
  ) {
    if (blocked && resource === "session-activities") {
      reads++;
      await barrier.promise;
    }
    return run.call(this, bound, resource, params);
  } as typeof run);
  const streams: Awaited<ReturnType<typeof subscribe>>[] = [];
  try {
    const alpha = f.workspace("alpha");
    taskWithSession(alpha.ledger!, task, { session });
    writeFixtureFile(source, rolloutBody(session, []));
    f.registry();
    const server = f.start();
    const connect = async (lastId?: string) => {
      const socket = await subscribe(server, "alpha", lastId, task);
      streams.push(socket);
      return socket;
    };
    const keeper = await connect();
    const reader = await connect();
    await Promise.all([keeper.next("snapshot.required"), reader.next("snapshot.required")]);
    appendFileSync(source, encodeRecord(turn(1, "t1", "task_started")));
    const [cursor] = await Promise.all([reader.next("session.activity"), keeper.next("session.activity")]);
    await reader.close();
    appendFileSync(source, encodeRecord(toolCall(2, "tool1")));
    const missed = await keeper.next("session.activity");
    expect(missed.id).not.toBe(cursor.id);
    expect(missed.data.session_id).toBe(session);

    blocked = true;
    alpha
      .ledger!.db.query("UPDATE tasks SET status='CLOSED', updated_at=?, closed_at=? WHERE task_id=?")
      .run(timestamp(3), timestamp(3), task);
    const reconnected = await connect(cursor.id);
    await until(() => reads > 0, "reconnect authorization read");
    // The stream is open but the authentic worker input is held before it
    // can observe CLOSED. Stale activity must not be exposed in this window.
    await Bun.sleep(100);
    expect(reconnected.frames.filter(({ event }) => event === "session.activity")).toEqual([]);
    barrier.resolve();
    await reconnected.next("snapshot.required");
    await keeper.next("snapshot.required");
    expect(reconnected.frames.filter(({ event }) => event === "session.activity")).toEqual([]);
  } finally {
    barrier.resolve();
    await Promise.all(streams.map((socket) => socket.close()));
    await f.close();
    intercept.mockRestore();
    if (oldSessions === undefined) delete process.env.FORGE_CODEX_SESSIONS_DIR;
    else process.env.FORGE_CODEX_SESSIONS_DIR = oldSessions;
  }
}, 20_000);

test("cold request queued behind real Git work survives the server's default idle timeout", async () => {
  const f = httpFixture();
  const hold = join(f.root, "hold");
  const log = join(f.root, "blocked.jsonl");
  const w = projectionFixture(f);
  const task = "slow-task";
  w.open(task);
  w.evidence(task, w.freeze(task));
  w.sync(task);
  const spawn = Bun.spawn;
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    const [argv, options] = args;
    if (Array.isArray(argv) && argv[1]?.endsWith("/src/ui/http/server.ts")) {
      return Reflect.apply(spawn, Bun, [
        [argv[0], "--preload", join(import.meta.dir, "read-model-refresh-preload.ts"), ...argv.slice(1)],
        {
          ...(options as object),
          env: { ...process.env, FORGE_FIXTURE_REFRESH_DIR: f.root, FORGE_FIXTURE_REFRESH_REPO: w.app.dir },
        },
      ]);
    }
    return Reflect.apply(spawn, Bun, args);
  }) as typeof Bun.spawn;
  const request = Scheduler.prototype.request;
  let queued = false;
  const observe = spyOn(Scheduler.prototype, "request").mockImplementation(function (
    this: Scheduler,
    job,
    lane,
    group,
  ) {
    if (job.resource === "events") queued = true;
    return request.call(this, job, lane, group);
  });
  const outstanding: Promise<unknown>[] = [];
  try {
    f.registry();
    const server = f.start();
    const base = `http://127.0.0.1:${server.port}${taskPath("gates", task)}`;
    writeFileSync(hold, "");
    const slow = fetch(base + "/workflow", { proxy: "" });
    outstanding.push(slow);
    void slow.catch(() => {});
    await until(() => existsSync(log) && readFileSync(log, "utf8").length > 0, "blocked Git worker");
    const started = performance.now();
    let settled = false;
    const second = fetch(base + "/events", { proxy: "" });
    outstanding.push(second);
    void second.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await until(() => queued, "cold request admitted to scheduler");
    await Bun.sleep(12_500);
    expect(performance.now() - started).toBeGreaterThan(10_000);
    expect(settled).toBe(false);
    expect((await f.exchange(server, "/api/health")).status).toBe(200);
    rmSync(hold);
    const [workflow, events] = await Promise.all([slow, second]);
    expect(workflow.status).toBe(200);
    expect(events.status).toBe(200);
    const page = (await events.json()) as { events: { task_id: string }[]; next_cursor: number | null };
    expect(page.events.length).toBeGreaterThan(0);
    expect(page.events.every(({ task_id }) => task_id === task)).toBe(true);
    await workflow.json();
  } finally {
    rmSync(hold, { force: true });
    await f.close();
    await Promise.allSettled(outstanding);
    observe.mockRestore();
    Bun.spawn = spawn;
  }
}, 30_000);
