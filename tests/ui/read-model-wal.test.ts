import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { httpFixture, instancePath, openTask } from "./http-fixture";
import { externalWriter } from "./sse-fixture";

type Page = {
  active_tasks: { task_id: string; title: string }[];
  freshness: { stale: boolean; refreshing: boolean; refreshed_at: string | null };
};

async function until(
  f: ReturnType<typeof httpFixture>,
  server: ReturnType<typeof f.start>,
  path: string,
  predicate: (page: Page) => boolean,
) {
  const deadline = performance.now() + 15000;
  do {
    const page = await f.json<Page>(server, path);
    if (predicate(page)) return page;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error("Workspace did not converge to the expected SQLite facts");
}

function fresh(page: Page) {
  return !page.freshness.stale && !page.freshness.refreshing && page.freshness.refreshed_at !== null;
}

test("A05 uncommitted WAL task values remain invisible, then independent commit converges", async () => {
  const f = httpFixture();
  let writer: Database | undefined;
  try {
    const w = f.workspace("alpha");
    const task = openTask(w.ledger!, "wal-task", "Committed title").task;
    f.registry();
    const server = f.start();
    const path = instancePath("alpha") + "/workspace";
    await until(f, server, path, (p) => fresh(p) && p.active_tasks[0]?.title === task.title);
    writer = new Database(w.dbPath);
    writer.run("BEGIN IMMEDIATE");
    writer.query("UPDATE tasks SET title=? WHERE task_id=?").run("Uncommitted title", task.task_id);
    for (let i = 0; i < 12; i++) {
      const page = await f.json<Page>(server, path);
      expect(page.active_tasks[0].title).toBe("Committed title");
    }
    writer.run("COMMIT");
    const updated = await until(
      f,
      server,
      path,
      (p) => fresh(p) && p.active_tasks[0]?.title === "Uncommitted title",
    );
    expect(updated.active_tasks).toHaveLength(1);
    expect(w.ledger!.getTask(task.task_id)?.title).toBe("Uncommitted title");
  } finally {
    if (writer?.inTransaction) writer.run("ROLLBACK");
    writer?.close();
    await f.close();
  }
}, 30000);

test("A05 quiet immutable WAL reader reopens after same-inode writable checkpoint", async () => {
  const f = httpFixture();
  const w = f.workspace("alpha", { missing: true });
  const directory = dirname(w.dbPath);
  try {
    externalWriter(
      f,
      w.path,
      "ledger.openTask({task_id:'quiet-task',title:'Quiet fixture',endpoint:'local',depth:'targeted'}); ledger.db.run('PRAGMA wal_checkpoint(TRUNCATE)');",
    );
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = w.dbPath + suffix;
      if (existsSync(sidecar)) {
        if (suffix === "-wal") expect(statSync(sidecar).size).toBe(0);
        rmSync(sidecar);
      }
    }
    const inode = statSync(w.dbPath).ino;
    chmodSync(w.dbPath, 0o400);
    chmodSync(directory, 0o500);
    f.registry();
    const server = f.start();
    const path = instancePath("alpha") + "/workspace";
    const original = await until(f, server, path, (p) => fresh(p) && p.active_tasks.length === 1);
    expect(original.active_tasks[0].task_id).toBe("quiet-task");
    chmodSync(directory, 0o700);
    chmodSync(w.dbPath, 0o600);
    externalWriter(
      f,
      w.path,
      "ledger.openTask({task_id:'checkpoint-task',title:'Checkpoint fixture',endpoint:'local',depth:'targeted'}); ledger.db.run('PRAGMA wal_checkpoint(TRUNCATE)');",
    );
    expect(statSync(w.dbPath).ino).toBe(inode);
    const current = await until(f, server, path, (p) => fresh(p) && p.active_tasks.length === 2);
    expect(current.active_tasks.map(({ task_id }) => task_id).sort()).toEqual([
      "checkpoint-task",
      "quiet-task",
    ]);
    expect(Date.parse(current.freshness.refreshed_at!)).toBeGreaterThan(
      Date.parse(original.freshness.refreshed_at!),
    );
  } finally {
    if (existsSync(directory)) chmodSync(directory, 0o700);
    if (existsSync(w.dbPath)) chmodSync(w.dbPath, 0o600);
    await f.close();
  }
}, 30000);
