import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { ReadModel } from "../../src/ui/read-model/model";
import { httpFixture, openTask, writeFixtureFile } from "./http-fixture";
import { rolloutBody, taskWithSession } from "./session-fixture";
import { externalWriter, subscribe } from "./sse-fixture";

async function until(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(15);
  }
}

test("C03 first task subscription retains cross-task ledger milestones during session initialization", async () => {
  const f = httpFixture();
  const sessions = join(f.root, "codex", "sessions");
  const oldSessions = process.env.FORGE_CODEX_SESSIONS_DIR;
  process.env.FORGE_CODEX_SESSIONS_DIR = sessions;
  const barrier = Promise.withResolvers<void>();
  let entered = false;
  const run = ReadModel.prototype.run;
  const intercept = spyOn(ReadModel.prototype, "run").mockImplementation(async function (
    this: ReadModel,
    bound,
    resource,
    params,
  ) {
    // Hold the real session read while the independent ledger watcher keeps running.
    if (resource === "session-activities") {
      entered = true;
      await barrier.promise;
    }
    return run.call(this, bound, resource, params);
  } as typeof run);
  const streams: Awaited<ReturnType<typeof subscribe>>[] = [];
  try {
    const alpha = f.workspace("alpha");
    const ledger = alpha.ledger!;
    ledger.db.run("PRAGMA journal_mode=WAL");
    const task = "subscribed-task";
    const changedTask = "other-task";
    const session = "fixture-session";
    taskWithSession(ledger, task, { session });
    openTask(ledger, changedTask);
    writeFixtureFile(join(sessions, "2026/01/01/rollout-fixture-session.jsonl"), rolloutBody(session, []));
    f.registry();
    const server = f.start();
    // Establish the ledger baseline before opening a task stream without Last-Event-ID.
    const observer = await subscribe(server, "alpha");
    streams.push(observer);
    await observer.next("snapshot.required");
    const first = await subscribe(server, "alpha", undefined, task);
    streams.push(first);
    await until(() => entered, "first subscription session read");

    const commit = (key: string) =>
      externalWriter(
        f,
        alpha.path,
        "ledger.recordDecision({task_id: args[0], key: args[1], summary: args[1]});",
        [changedTask, key],
      );
    const belongsTo = (seq: number) => (data: Record<string, unknown>) =>
      data.instance_id === "alpha" && data.task_id === changedTask && data.seq === seq;
    commit("during-session-read");
    // This confirms the committed event reached the same-instance watcher before releasing the read.
    await observer.next("ledger.milestone", belongsTo(2));
    barrier.resolve();
    const received = await first.next("ledger.milestone", belongsTo(2));
    expect(received.data.event_type).toBe("DECISION_LOCKED");
    await until(() => first.frames.some(({ event }) => event === "snapshot.required"), "initial snapshot");

    commit("after-session-read");
    const next = await first.next("ledger.milestone", belongsTo(3));
    expect(next.id).not.toBe(received.id);
    await observer.next("ledger.milestone", belongsTo(3));
    expect(
      first.frames
        .filter(({ event, data }) => event === "ledger.milestone" && data.task_id === changedTask)
        .map(({ data }) => data.seq),
    ).toEqual([2, 3]);
  } finally {
    barrier.resolve();
    await Promise.all(streams.map((socket) => socket.close()));
    await f.close();
    intercept.mockRestore();
    if (oldSessions === undefined) delete process.env.FORGE_CODEX_SESSIONS_DIR;
    else process.env.FORGE_CODEX_SESSIONS_DIR = oldSessions;
  }
}, 20_000);
