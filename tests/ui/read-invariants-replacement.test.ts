import { expect, test } from "bun:test";
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, openTask, taskPath } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

type Workflow = {
  task: { task_id: string; title: string };
  freshness: { stale: boolean; refreshing: boolean; refreshed_at: string | null };
};

async function waitFor<T>(read: () => Promise<T> | T, ready: (value: T) => boolean) {
  const deadline = performance.now() + 15000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error("SQLite replacement did not converge");
}

test("A04 same-path real SQLite replacement revokes a late refresh and excludes old facts", async () => {
  const f = httpFixture();
  const w = projectionFixture(f, "alpha");
  const beta = f.workspace("beta");
  const successor = f.workspace("replacement");
  const shared = "shared-task";
  w.open(shared);
  w.evidence(shared, w.freeze(shared));
  w.sync(shared);
  openTask(w.ledger, "old-only", "Old physical database");
  openTask(beta.ledger!, shared, "Independent Beta");
  openTask(successor.ledger!, shared, "Replacement database");
  openTask(successor.ledger!, "new-only", "New physical database");
  expect(successor.ledger!.verify().ok).toBe(true);
  successor.ledger!.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  successor.ledger!.closeDb();
  const oldInode = statSync(w.workspace.dbPath).ino;
  const rootInode = statSync(w.workspace.path).ino;
  const directory = join(w.workspace.path, ".workbench/ledger");
  const originalDirectory = statSync(directory).ino;
  const hold = join(f.root, "hold");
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
  f.registry(f.entries.slice(0, 2));
  const server = f.start();
  const path = taskPath("alpha", shared) + "/workflow";
  const read = () => f.json<Workflow>(server, path);
  const fresh = (row: Workflow) =>
    !row.freshness.stale && !row.freshness.refreshing && row.freshness.refreshed_at !== null;
  try {
    const initial = await waitFor(read, fresh);
    expect(initial.task.title).not.toBe("Replacement database");
    const betaPath = taskPath("beta", shared) + "/workflow";
    const independent = await waitFor(() => f.json<Workflow>(server, betaPath), fresh);
    expect(independent.task.title).toBe("Independent Beta");
    writeFileSync(hold, "");
    w.ledger.recordBlocker({
      task_id: shared,
      action: "open",
      blocker_id: "old-marker",
      summary: "Old generation blocker",
    });
    const stale = await read();
    expect(stale.freshness).toMatchObject({ stale: true, refreshing: true });
    expect(stale.task).toEqual(initial.task);
    await waitFor(() => existsSync(join(f.root, "blocked.jsonl")), Boolean);
    // Move the retired database and its sidecars away while retaining the
    // same canonical workbench and ledger directory inodes.
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = w.workspace.dbPath + suffix;
      if (existsSync(file)) renameSync(file, w.workspace.dbPath + ".retired" + suffix);
    }
    renameSync(successor.dbPath, w.workspace.dbPath);
    expect(statSync(w.workspace.dbPath).ino).not.toBe(oldInode);
    expect(statSync(w.workspace.path).ino).toBe(rootInode);
    expect(statSync(directory).ino).toBe(originalDirectory);
    const removed = await f.exchange(server, taskPath("alpha", "old-only") + "/workflow");
    expect(removed.status).toBe(404);
    const home = await f.json<{
      instances: { id: string; active_tasks: { task_id: string; title: string }[] }[];
    }>(server, "/api/home");
    const alpha = home.instances.find(({ id }) => id === "alpha");
    expect(alpha?.active_tasks.map(({ task_id }) => task_id).sort()).toEqual(["new-only", shared]);
    expect(alpha?.active_tasks.find(({ task_id }) => task_id === shared)?.title).toBe("Replacement database");
    expect(home.instances.find(({ id }) => id === "beta")?.active_tasks).toMatchObject([
      { task_id: shared, title: "Independent Beta" },
    ]);
    rmSync(hold);
    const next = await waitFor(read, (row) => fresh(row) && row.task.title === "Replacement database");
    expect(JSON.stringify(next)).not.toContain("old-marker");
    for (let i = 0; i < 3; i++) expect(await read()).toEqual(next);
    expect((await f.json<Workflow>(server, betaPath)).task).toEqual(independent.task);
    console.log(
      JSON.stringify({
        case: "A04",
        same_root: true,
        same_directory: true,
        new_database: true,
        removed_before_release: 404,
        current_title: next.task.title,
      }),
    );
  } finally {
    rmSync(hold, { force: true });
    Bun.spawn = spawn;
    await f.close();
  }
}, 45000);
