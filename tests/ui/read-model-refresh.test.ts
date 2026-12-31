import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { httpFixture, taskPath } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

type Workflow = {
  gaps: { blockers: { blocker_id: string }[] };
  freshness: { stale: boolean; refreshing: boolean; refreshed_at: string | null };
};
async function waitFor<T>(read: () => Promise<T> | T, ready: (value: T) => boolean, description: string) {
  const deadline = performance.now() + 15000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for " + description);
}

test("A02/A03 blocked Git refresh deduplicates concurrent readers, publishes and retries failure", async () => {
  const f = httpFixture();
  const w = projectionFixture(f);
  const id = "slow-task";
  w.open(id);
  w.evidence(id, w.freeze(id));
  w.sync(id);
  const hold = join(f.root, "hold");
  const log = join(f.root, "blocked.jsonl");
  const failure = join(f.root, "fail");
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
  f.registry();
  const server = f.start();
  const path = taskPath("gates", id) + "/workflow";
  const read = () => f.json<Workflow>(server, path);
  const settled = (row: Workflow) =>
    !row.freshness.stale && !row.freshness.refreshing && row.freshness.refreshed_at !== null;
  const blocked = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  try {
    const warm = await waitFor(read, settled, "warm workflow");
    expect(warm.gaps.blockers).toEqual([]);
    writeFileSync(hold, "");
    w.ledger.recordBlocker({
      task_id: id,
      action: "open",
      blocker_id: "fixture-blocker",
      summary: "Needs action",
    });
    const stale = await read();
    expect(stale.freshness).toEqual({
      stale: true,
      refreshing: true,
      refreshed_at: warm.freshness.refreshed_at,
    });
    expect(stale.gaps.blockers).toEqual([]);
    await waitFor(blocked, (rows) => rows.length === 1, "Git worker barrier");
    const concurrent = await Promise.all(Array.from({ length: 12 }, read));
    for (const row of concurrent) expect(row).toEqual(stale);
    expect(blocked()).toHaveLength(1);
    expect((await f.exchange(server, "/api/health")).status).toBe(200);
    rmSync(hold);
    const recovered = await waitFor(
      read,
      (row) => settled(row) && row.gaps.blockers.length === 1,
      "successful publication",
    );
    expect(recovered.gaps.blockers).toMatchObject([{ blocker_id: "fixture-blocker" }]);
    expect(Date.parse(recovered.freshness.refreshed_at!)).toBeGreaterThan(
      Date.parse(warm.freshness.refreshed_at!),
    );
    expect(await read()).toEqual(recovered);
    writeFileSync(hold, "");
    writeFileSync(failure, "");
    w.ledger.recordBlocker({
      task_id: id,
      action: "close",
      blocker_id: "fixture-blocker",
      summary: "Resolved",
    });
    const old = await read();
    expect(old.freshness).toEqual({
      stale: true,
      refreshing: true,
      refreshed_at: recovered.freshness.refreshed_at,
    });
    expect(old.gaps.blockers).toEqual(recovered.gaps.blockers);
    await waitFor(blocked, (rows) => rows.length === 2, "failing worker barrier");
    rmSync(hold);
    const rejected = await waitFor(
      read,
      (row) => row.freshness.stale && !row.freshness.refreshing,
      "failed refresh",
    );
    expect(rejected.gaps.blockers).toEqual(old.gaps.blockers);
    expect(rejected.freshness.refreshed_at).toEqual(recovered.freshness.refreshed_at);
    rmSync(failure);
    const final = await waitFor(
      read,
      (row) => settled(row) && row.gaps.blockers.length === 0,
      "recovered refresh",
    );
    expect(Date.parse(final.freshness.refreshed_at!)).toBeGreaterThan(
      Date.parse(recovered.freshness.refreshed_at!),
    );
  } finally {
    rmSync(hold, { force: true });
    rmSync(failure, { force: true });
    Bun.spawn = spawn;
    await f.close();
  }
}, 45000);
