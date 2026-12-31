import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReadModel } from "../../src/ui/read-model/model";
import { httpFixture, instancePath, openTask, taskPath } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";
import { subscribe } from "./sse-fixture";

type Workflow = { task: { title: string }; freshness: { stale: boolean; refreshing: boolean } };

for (const mutation of ["revoke", "replace"] as const) {
  test(`B-2 three bindings share probe slots without disturbing Beta on Alpha ${mutation}`, async () => {
    const f = httpFixture();
    const beta = projectionFixture(f, "beta");
    const gamma = f.workspace("gamma");
    const alpha = f.workspace("alpha");
    const replacement = f.workspace("replacement");
    beta.open("beta-task");
    beta.evidence("beta-task", beta.freeze("beta-task"));
    beta.sync("beta-task");
    openTask(gamma.ledger!, "gamma-task");
    openTask(alpha.ledger!, "alpha-task", "old Alpha");
    openTask(replacement.ledger!, "alpha-task", "new Alpha");
    replacement.ledger!.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    replacement.ledger!.closeDb();
    f.registry(f.entries.slice(0, 3));
    const original = Bun.spawn;
    const hold = join(f.root, "git-hold");
    const entered = join(f.root, "git-entered");
    const pathname = (name: string) => taskPath(name, `${name}-task`) + "/workflow";
    Bun.spawn = ((...args: Parameters<typeof original>) => {
      const [argv, options] = args;
      if (Array.isArray(argv) && argv[1]?.endsWith("/src/ui/http/server.ts")) {
        return Reflect.apply(original, Bun, [
          [argv[0], "--preload", join(import.meta.dir, "probe-lifetime-preload.ts"), ...argv.slice(1)],
          {
            ...(options as object),
            env: {
              ...process.env,
              FORGE_PROBE_LIFETIME_ROOT: f.root,
              FORGE_PROBE_LIFETIME_REPO: beta.app.dir,
              CODEX_HOME: join(f.root, "codex-home"),
            },
          },
        ]);
      }
      return Reflect.apply(original, Bun, args);
    }) as typeof original;
    let pending: ReturnType<typeof f.exchange> | undefined;
    try {
      const server = f.start();
      writeFileSync(hold, "");
      pending = f.exchange(server, pathname("beta"));
      void pending.catch(() => {}); // The finally block also awaits this request on assertion failure.
      const deadline = performance.now() + 4000;
      while (!existsSync(entered)) {
        if (performance.now() >= deadline) throw new Error("Beta did not enter Git barrier");
        await Bun.sleep(10);
      }
      expect((await f.json<Workflow>(server, pathname("gamma"))).task.title).toBe("gamma-task");
      expect((await f.json<Workflow>(server, pathname("alpha"))).task.title).toBe("old Alpha");
      const samples = readFileSync(join(f.root, "probe-samples"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as [string, number]);
      const pid = (root: string) => samples.find(([path]) => path === root)?.[1];
      expect(pid(beta.workspace.path)).toBeNumber();
      expect(pid(alpha.path)).toBe(pid(beta.workspace.path));
      expect(pid(gamma.path)).toBeNumber();
      expect(pid(gamma.path)).not.toBe(pid(beta.workspace.path));
      expect(samples.filter(([, id]) => id === pid(beta.workspace.path)).at(-1)?.[0]).toBe(alpha.path);
      if (mutation === "revoke") {
        f.registry(f.entries.slice(0, 2));
        await f.json(server, pathname("alpha"), 404);
      } else {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          const file = alpha.dbPath + suffix;
          if (existsSync(file)) renameSync(file, alpha.dbPath + ".retired" + suffix);
        }
        renameSync(replacement.dbPath, alpha.dbPath);
        expect((await f.json<Workflow>(server, pathname("alpha"))).task.title).toBe("new Alpha");
      }
      rmSync(hold);
      const response = await pending;
      expect(response.status, response.body).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({
        task: { title: "beta-task" },
        freshness: { stale: false, refreshing: false },
      });
    } finally {
      rmSync(hold, { force: true });
      Bun.spawn = original;
      await f.close();
      await pending?.catch(() => {});
    }
  }, 30000);
}

test("Q3-5 drift before worker dispatch recovers a cold read without another GET", async () => {
  const f = httpFixture();
  const alpha = f.workspace("alpha");
  openTask(alpha.ledger!, "drift-task");
  f.registry();
  const server = f.start();
  const stream = await subscribe(server, "alpha");
  // The method returns the real sampled version, then saves a real config change before refresh begins.
  const model = ReadModel.prototype as unknown as { version: (...args: unknown[]) => string };
  const original = model.version;
  let drifted = false;
  model.version = function (...args) {
    const value = Reflect.apply(original, this, args);
    if (!drifted && (args[0] as { resource: string }).resource === "workflow") {
      drifted = true;
      appendFileSync(join(alpha.path, ".workbench/workbench.yaml"), "\n# concurrent config save\n");
    }
    return value;
  };
  const path = instancePath("alpha") + "/tasks/drift-task/workflow";
  try {
    const response = await f.exchange(server, path);
    expect(drifted).toBe(true);
    expect(response.status).toBe(503);
    await stream.next("readmodel.updated", (data) => data.resource === "workflow", 6000);
    expect(await f.json<Workflow>(server, path)).toMatchObject({
      task: { title: "drift-task" },
      freshness: { stale: false, refreshing: false },
    });
  } finally {
    model.version = original;
    await stream.close();
    await f.close();
  }
}, 15000);
