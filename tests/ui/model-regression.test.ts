import { expect, spyOn, test } from "bun:test";
import { existsSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SnapshotClient } from "../../ui/src/client";
import { httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";
import { externalWriter, subscribe } from "./sse-fixture";

type Fixture = ReturnType<typeof httpFixture>;
type Fresh = { freshness: { stale: boolean; refreshing: boolean; refreshed_at: string | null } };
type Workspace = Fresh & {
  active_tasks: { task_id: string; title: string }[];
  health: unknown;
  blueprint: unknown;
};
type Workflow = Fresh & { task: { title: string }; gaps: { blockers: { blocker_id: string }[] } };
const fresh = (row: Fresh) =>
  !row.freshness.stale && !row.freshness.refreshing && row.freshness.refreshed_at !== null;

async function waitFor<T>(read: () => T | Promise<T>, ready: (value: T) => boolean, description: string) {
  const deadline = performance.now() + 12000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for " + description);
}

function controlledServer(f: Fixture, repo: string) {
  const original = Bun.spawn;
  Bun.spawn = ((...args: Parameters<typeof original>) => {
    const [argv, options] = args;
    if (Array.isArray(argv) && argv[1]?.endsWith("/src/ui/http/server.ts")) {
      return Reflect.apply(original, Bun, [
        [argv[0], "--preload", join(import.meta.dir, "model-regression-preload.ts"), ...argv.slice(1)],
        {
          ...(options as object),
          env: {
            ...process.env,
            FORGE_MODEL_REGRESSION_ROOT: f.root,
            FORGE_MODEL_REGRESSION_REPO: repo,
            CODEX_HOME: join(f.root, "codex-home"),
          },
        },
      ]);
    }
    return Reflect.apply(original, Bun, args);
  }) as typeof original;
  const file = (name: string) => join(f.root, name);
  return {
    start: () => f.start(),
    hold: (kind: string) => writeFileSync(file(kind + "-hold"), ""),
    fail: (kind: string) => writeFileSync(file(kind + "-fail"), ""),
    entered: (kind: string) => waitFor(() => existsSync(file(kind + "-entered")), Boolean, kind + " barrier"),
    release: (kind: string) => rmSync(file(kind + "-hold"), { force: true }),
    async close() {
      for (const kind of ["git", "runs"]) {
        rmSync(file(kind + "-hold"), { force: true });
        rmSync(file(kind + "-fail"), { force: true });
      }
      Bun.spawn = original;
      await f.close();
    },
  };
}

test("B-1 local anchor fault preserves registered instances and independent home facts", async () => {
  const f = httpFixture();
  try {
    const alpha = f.workspace("alpha");
    const beta = f.workspace("beta");
    openTask(beta.ledger!, "beta-task");
    symlinkSync(".codex", join(alpha.path, ".codex"));
    f.registry();
    const server = f.start();
    const instances = await f.json<{ instances: { id: string }[] }>(server, "/api/instances");
    expect(instances.instances.map((row) => row.id)).toEqual(["alpha", "beta"]);
    const home = await f.json<{ instances: (Workspace & { id: string })[] }>(server, "/api/home");
    expect(home.instances.map((row) => row.id)).toEqual(["alpha", "beta"]);
    expect(home.instances[0]?.freshness.stale).toBe(true);
    expect(home.instances[1]?.active_tasks.map((row) => row.task_id)).toEqual(["beta-task"]);
  } finally {
    await f.close();
  }
}, 20000);

test("B-3 drifting worker converges by background retry before any further GET", async () => {
  const f = httpFixture();
  const w = projectionFixture(f, "alpha");
  const id = "drift-task";
  w.open(id);
  w.evidence(id, w.freeze(id));
  w.sync(id);
  const control = controlledServer(f, w.app.dir);
  f.registry();
  const server = control.start();
  const stream = await subscribe(server, "alpha");
  const read = () => f.json<Workflow>(server, taskPath("alpha", id) + "/workflow");
  try {
    const initial = await waitFor(read, fresh, "warm workflow");
    await stream.next("readmodel.updated", (data) => data.resource === "workflow");
    expect(initial.gaps.blockers).toEqual([]);
    control.hold("git");
    w.ledger.recordBlocker({ task_id: id, action: "open", blocker_id: "first", summary: "First" });
    expect((await read()).freshness).toMatchObject({ stale: true, refreshing: true });
    await control.entered("git");
    externalWriter(
      f,
      w.workspace.path,
      "ledger.recordBlocker({task_id:'drift-task',action:'open',blocker_id:'second',summary:'Second'});",
    );
    control.release("git");
    await stream.next("readmodel.updated", (data) => data.resource === "workflow", 12000);
    const next = await read();
    expect(fresh(next)).toBe(true);
    expect(next.gaps.blockers.map((row) => row.blocker_id).sort()).toEqual(["first", "second"]);
  } finally {
    await stream.close();
    await control.close();
  }
}, 30000);

test("B-2 Alpha replacement preserves Beta's already running cold read", async () => {
  const f = httpFixture();
  const alpha = f.workspace("alpha");
  const beta = projectionFixture(f, "beta");
  const replacement = f.workspace("replacement");
  openTask(alpha.ledger!, "old-task");
  openTask(replacement.ledger!, "new-task");
  replacement.ledger!.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  replacement.ledger!.closeDb();
  beta.open("beta-task");
  beta.evidence("beta-task", beta.freeze("beta-task"));
  beta.sync("beta-task");
  const control = controlledServer(f, beta.app.dir);
  f.registry(f.entries.slice(0, 2));
  const server = control.start();
  try {
    await f.json<Workspace>(server, instancePath("alpha") + "/workspace");
    control.hold("git");
    const pending = f.exchange(server, taskPath("beta", "beta-task") + "/workflow");
    await control.entered("git");
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = alpha.dbPath + suffix;
      if (existsSync(file)) renameSync(file, alpha.dbPath + ".retired" + suffix);
    }
    renameSync(replacement.dbPath, alpha.dbPath);
    const newAlpha = await f.json<Workspace>(server, instancePath("alpha") + "/workspace");
    expect(newAlpha.active_tasks.map((row) => row.task_id)).toEqual(["new-task"]);
    control.release("git");
    const response = await pending;
    expect(response.status).toBe(200);
    expect((JSON.parse(response.body) as Workflow).task.title).toBe("beta-task");
  } finally {
    await control.close();
  }
}, 30000);

test("B-10 completion revalidates a fresh observed legacy resource and suppresses duplicate revisions", async () => {
  const path = "/api/instances/fixture/overview";
  const client = new SnapshotClient();
  let value = "initial";
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({ value, freshness: { stale: false } }), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
  const stop = client.subscribe(path, () => {});
  try {
    await client.read(path, 0);
    value = "changed";
    await client.complete(path, 1, () => true);
    expect(client.get(path)).toMatchObject({ state: "ready", value: { value: "changed" } });
    await client.complete(path, 1, () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    client.dispose();
    fetch.mockRestore();
  }
});

test("B-4 failed blueprint retains the complete workspace publication until both sides succeed", async () => {
  const f = httpFixture();
  const w = projectionFixture(f, "alpha");
  w.open("first-task");
  w.evidence("first-task", w.freeze("first-task"));
  w.sync("first-task");
  writeFixtureFile(join(f.root, "codex-home/config.toml"), "# model-regression-trust-marker\n");
  writeFixtureFile(join(w.workspace.path, ".codex/hooks.json"), "{}");
  const control = controlledServer(f, "");
  f.registry();
  const server = control.start();
  const read = () => f.json<Workspace>(server, instancePath("alpha") + "/workspace");
  try {
    const initial = await waitFor(read, fresh, "complete workspace");
    control.hold("runs");
    control.fail("runs");
    openTask(w.ledger, "second-task");
    const stale = await read();
    expect(stale.freshness).toMatchObject({
      stale: true,
      refreshing: true,
      refreshed_at: initial.freshness.refreshed_at,
    });
    await control.entered("runs");
    // The independent task side is free to compute while diagnostics are blocked.
    await Bun.sleep(400);
    const blocked = await read();
    expect(blocked.active_tasks).toEqual(initial.active_tasks);
    expect(blocked.health).toEqual(initial.health);
    expect(blocked.blueprint).toEqual(initial.blueprint);
    expect(blocked.freshness.refreshed_at).toBe(initial.freshness.refreshed_at);
    control.release("runs");
    const failed = await waitFor(
      read,
      (row) => row.freshness.stale && !row.freshness.refreshing,
      "failed diagnostics",
    );
    expect(failed).toEqual({ ...initial, freshness: { ...initial.freshness, stale: true } });
    rmSync(join(f.root, "runs-fail"));
    const next = await waitFor(read, fresh, "recovered workspace");
    expect(next.active_tasks.map((row) => row.task_id).sort()).toEqual(["first-task", "second-task"]);
    expect(Date.parse(next.freshness.refreshed_at!)).toBeGreaterThan(
      Date.parse(initial.freshness.refreshed_at!),
    );
  } finally {
    await control.close();
  }
}, 30000);

test("Q2-8 unchanged periodic overview diagnostics do not emit completion notifications", async () => {
  const f = httpFixture();
  const w = f.workspace("alpha");
  openTask(w.ledger!, "first-task");
  f.registry();
  const server = f.start();
  const stream = await subscribe(server, "alpha");
  const path = instancePath("alpha") + "/overview";
  const read = async () => {
    const result = await f.exchange(server, path);
    expect(result.status).toBe(200);
    return JSON.parse(result.body) as Fresh;
  };
  const original = Date.now;
  try {
    const initial = await waitFor(read, fresh, "warm overview");
    await stream.next("readmodel.updated", (data) => data.resource === "overview");
    const offset = stream.frames.length;
    // Advance only the service scheduler clock. Workers still materialize actual diagnostics.
    Date.now = () => original() + 31000;
    await Bun.sleep(3000);
    const next = await read();
    expect(fresh(next)).toBe(true);
    expect(Date.parse(next.freshness.refreshed_at!)).toBeGreaterThan(
      Date.parse(initial.freshness.refreshed_at!),
    );
    await Bun.sleep(300);
    expect(
      stream.frames
        .slice(offset)
        .filter(({ event, data }) => event === "readmodel.updated" && data.resource === "overview"),
    ).toEqual([]);
  } finally {
    Date.now = original;
    await stream.close();
    await f.close();
  }
}, 15000);
