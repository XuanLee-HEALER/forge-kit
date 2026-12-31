import { expect, spyOn, test } from "bun:test";
import { dirname, join } from "node:path";
import { renameSync, rmSync } from "node:fs";
import { ProjectionCache } from "../../src/ui/projections/projection-cache";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, openTask, writeFixtureFile } from "./http-fixture";
import {
  cacheDetail,
  cacheFixture,
  cacheOverview,
  cacheTask,
  comparable,
  gitProbe,
  sample,
  scopeDoc,
} from "./projection-cache-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

const unsafeCheckout = "The attached checkout or its locked inputs could not be verified safely.";
const unreadable = {
  code: "ledger_unavailable",
  message: "The ledger could not be read. Check it locally and retry.",
  retryable: true,
};
const missingLedger = {
  code: "ledger_missing",
  message: "The instance ledger has not been created. Retry after Forge creates it.",
  retryable: true,
};
const missingTask = {
  code: "not_found",
  message: "The task was not found in this instance.",
  retryable: false,
};
const unregistered = { code: "not_found", message: "The instance is not registered.", retryable: false };

test("H04 reads current authorization and reports ledger errors despite a passing hot projection", async () => {
  const f = httpFixture();
  const w = projectionFixture(f);
  const other = f.workspace("replacement-ledger");
  openTask(other.ledger!, "other-task");
  w.open(cacheTask);
  w.evidence(cacheTask, w.freeze(cacheTask));
  w.sync(cacheTask);
  f.registry();
  const server = f.start();
  const probe = gitProbe();
  const path = cacheDetail();
  const home = dirname(w.workspace.dbPath);
  const hidden = home + ".hidden";
  const replacement = dirname(other.dbPath);
  try {
    const cold = await sample<TaskDetail>(f, server, path, probe);
    expect(cold.body.stages.every((s) => s.state === "pass")).toBe(true);
    expect((await sample(f, server, path, probe)).git).toHaveLength(0);

    renameSync(home, hidden);
    try {
      expect(await f.json(server, path, 503)).toEqual({ error: missingLedger });
      writeFixtureFile(w.workspace.dbPath, "INVALID_DATABASE_SENTINEL");
      expect(await f.json(server, path, 503)).toEqual({ error: unreadable });
      rmSync(home, { recursive: true });
      renameSync(replacement, home);
      try {
        expect(await f.json(server, path, 404)).toEqual({ error: missingTask });
      } finally {
        renameSync(home, replacement);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      renameSync(hidden, home);
    }

    w.ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run("Recovered current task", cacheTask);
    const recovered = await sample<TaskDetail>(f, server, path, probe);
    const control = await sample<TaskDetail>(f, f.start(), path, probe);
    expect(recovered.body).toEqual(control.body);
    expect(recovered.body.task.title).toBe("Recovered current task");
    expect(recovered.body.stages).toEqual(cold.body.stages);
    expect((await sample(f, server, path, probe)).git).toHaveLength(0);
    console.log(
      JSON.stringify({
        case: "H04",
        errors: ["ledger_missing", "ledger_unavailable", missingTask.code],
        recovered_git: recovered.git.length,
      }),
    );
  } finally {
    probe.restore();
    await f.close();
  }
}, 45_000);

test("H04 checkout changing between paired reads loses passing evidence and safely recovers", async () => {
  const f = httpFixture();
  const w = projectionFixture(f);
  w.open(cacheTask);
  w.evidence(cacheTask, w.freeze(cacheTask));
  w.sync(cacheTask);
  f.registry();
  const server = f.start();
  const { dir, base, head, branch } = w.app;
  const ref = "refs/heads/" + branch;
  let armed = false;
  let checkoutReads = 0;
  const probe = gitProbe((argv) => {
    if (
      armed &&
      argv[2] === dir &&
      argv.slice(-3).join(" ") === "rev-parse HEAD " + ref &&
      ++checkoutReads === 2
    )
      w.git(dir, "update-ref", ref, base, head);
  });
  const path = cacheDetail();
  try {
    const passing = await sample<TaskDetail>(f, server, path, probe);
    expect(passing.body.stages.every((s) => s.state === "pass")).toBe(true);
    expect((await sample(f, server, path, probe)).git).toHaveLength(0);
    const doc = scopeDoc(w.workspace.path);
    const initial = f.read(doc);
    // Force a cache miss independently of the ref flip injected during the recomputation.
    writeFixtureFile(doc + ".next", initial);
    renameSync(doc + ".next", doc);
    const lock = join(w.workspace.path, ".workbench/kit-lock.json");
    writeFixtureFile(lock + ".next", f.read(lock));
    renameSync(lock + ".next", lock);
    async function race(target: typeof server, warm = false) {
      checkoutReads = 0;
      probe.reset();
      armed = true;
      try {
        let result = await f.exchange(target, path);
        const first = JSON.parse(result.body);
        if (warm) {
          expect(result.status).toBe(200);
          const { freshness, ...old } = first;
          expect(freshness).toEqual({ ...passing.freshness, stale: true, refreshing: true });
          expect(old).toEqual(passing.body);
        }
        const deadline = Date.now() + 8000;
        while (result.status === 200 && JSON.parse(result.body).freshness?.refreshing) {
          expect(Date.now()).toBeLessThan(deadline);
          await Bun.sleep(20);
          result = await f.exchange(target, path);
        }
        expect(checkoutReads).toBe(2);
        expect(probe.commands.length).toBeGreaterThan(0);
        const { freshness, ...body } = JSON.parse(result.body);
        if (warm && freshness?.stale) {
          expect(freshness).toEqual({ ...passing.freshness, stale: true, refreshing: false });
          expect(body).toEqual(passing.body);
        } else if (result.status === 200) {
          const detail = body as TaskDetail;
          expect(detail.readiness!.state).toBe("insufficient");
          expect(detail.readiness!.attachments).toEqual([
            expect.objectContaining({ repo: "app", reason: unsafeCheckout, result: null }),
          ]);
          expect(detail.stages.every((s) => s.state === "insufficient")).toBe(true);
        } else {
          expect({ status: result.status, body }).toEqual({ status: 503, body: { error: unreadable } });
        }
        return { status: result.status, freshness, body };
      } finally {
        armed = false;
      }
    }
    const raced = await race(server, true);
    w.git(dir, "update-ref", ref, head, base);
    await race(f.start());

    writeFixtureFile(doc, "Scope drift after unstable checkout\n");
    const drifted = await sample<TaskDetail>(
      f,
      server,
      path,
      probe,
      undefined,
      passing.freshness?.refreshed_at,
    );
    const independent = await sample<TaskDetail>(f, f.start(), path, probe);
    expect(drifted.body).toEqual(independent.body);
    expect(drifted.body.spec!.drift_detected).toBe(true);
    expect(drifted.body.stages[0].state).toBe("fail");
    w.git(dir, "update-ref", ref, head, base);
    writeFixtureFile(doc, initial);
    const recovered = await sample<TaskDetail>(
      f,
      server,
      path,
      probe,
      undefined,
      drifted.freshness?.refreshed_at,
    );
    expect(recovered.body).toEqual(passing.body);
    expect((await sample(f, server, path, probe)).git).toHaveLength(0);
    console.log(
      JSON.stringify({
        case: "H04",
        checkout_reads: checkoutReads,
        raced_status: raced.status,
        reason: raced.status === 503 ? unreadable.code : unsafeCheckout,
        drift: true,
        recovered: true,
      }),
    );
  } finally {
    probe.restore();
    await f.close();
  }
}, 45_000);

test("H05 hot snapshots stay scoped to current registration, task membership and physical root", async () => {
  const f = httpFixture();
  const alpha = cacheFixture(f, "alpha");
  const beta = cacheFixture(f, "beta");
  f.workspace("empty");
  const gamma = f.workspace("gamma");
  alpha.seed(cacheTask);
  beta.seed(cacheTask);
  openTask(gamma.ledger!, cacheTask, "Replacement physical root");
  openTask(beta.ledger!, "beta-only", "Beta private task");
  for (const [w, title] of [
    [alpha, "Alpha project"],
    [beta, "Beta project"],
  ] as const) {
    w.ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(title, cacheTask);
    seedMarker(w.ledger, title);
  }
  const [entryA, entryB, entryEmpty, entryG] = f.entries;
  f.registry([entryA, entryB]);
  const server = f.start();
  const probe = gitProbe();
  const overview = (id: string, previousCheck?: string) =>
    sample<Overview>(f, server, cacheOverview(id), probe, previousCheck);
  const detail = (id: string) => sample<TaskDetail>(f, server, cacheDetail(cacheTask, id), probe);
  try {
    const byId = [
      { id: "alpha", title: "Alpha project", root: alpha.root },
      { id: "beta", title: "Beta project", root: beta.root },
    ];
    const checkTimes = new Map<string, string>();
    for (const [index, count] of [byId, byId.slice().reverse()].entries()) {
      for (const { id, title, root } of count) {
        const overviewRead = await overview(id, checkTimes.get(id));
        checkTimes.set(id, overviewRead.body.doctor.checked_at);
        const detailRead = await detail(id);
        expect(overviewRead.body.instance).toMatchObject({ id, root });
        expect(detailRead.body.task.title).toBe(title);
        expect(detailRead.body.milestones.map((event) => event.summary)).toContain(title + " opening");
        if (index) {
          expect(overviewRead.git).toHaveLength(0);
          expect(detailRead.git).toHaveLength(0);
        } else {
          expect(overviewRead.git.length).toBeGreaterThan(0);
          // A detail may reuse the active task materialized by overview. A separate cold binding
          // must still execute the real Git checks for this instance's own task.
          const independent = await sample<TaskDetail>(f, f.start(), cacheDetail(cacheTask, id), probe);
          expect(independent.git.length).toBeGreaterThan(0);
          expect(independent.body).toEqual(detailRead.body);
        }
      }
    }

    const renamed = { ...entryA, name: "Renamed Alpha" };
    f.registry([renamed, entryB]);
    expect((await overview("alpha")).body.instance).toMatchObject({ name: renamed.name, root: alpha.root });
    f.registry([entryB]);
    for (const path of [cacheOverview("alpha"), cacheDetail(cacheTask, "alpha")])
      expect(await f.json(server, path, 404)).toEqual({ error: unregistered });
    expect((await detail("beta")).body.task.title).toBe("Beta project");

    f.registry([renamed, entryB]);
    expect((await detail("alpha")).body.task.title).toBe("Alpha project");
    f.registry([{ ...renamed, root: beta.root }]);
    expect((await overview("alpha")).body.instance).toMatchObject({
      id: "alpha",
      root: beta.root,
      name: renamed.name,
    });
    expect((await detail("alpha")).body.task.title).toBe("Beta project");

    f.registry([{ ...renamed, root: entryEmpty.root }]);
    expect(await f.json(server, cacheDetail(cacheTask, "alpha"), 404)).toEqual({ error: missingTask });
    expect((await overview("alpha")).body.active_tasks).toEqual([]);

    f.registry([entryA]);
    expect((await detail("alpha")).body.task.title).toBe("Alpha project");
    renameSync(alpha.root, alpha.root + ".old");
    const removed = await f.json<{ instances: { id: string }[] }>(server, "/api/instances");
    expect(removed.instances.map(({ id }) => id)).not.toContain("alpha");
    for (const path of [cacheOverview("alpha"), cacheDetail(cacheTask, "alpha")])
      expect(await f.json(server, path, 404)).toEqual({ error: unregistered });
    renameSync(entryG.root, alpha.root);
    f.registry([entryA]);
    const replacement = await overview("alpha");
    expect(replacement.body.instance).toMatchObject({ id: "alpha", root: alpha.root });
    expect((await detail("alpha")).body.task.title).toBe("Replacement physical root");
    expect(await f.json(server, cacheDetail("beta-only", "alpha"), 404)).toEqual({ error: missingTask });
    const current = await overview("alpha", replacement.body.doctor.checked_at);
    const control = await sample<Overview>(f, f.start(), cacheOverview("alpha"), probe);
    expect(comparable(current.body)).toEqual(comparable(control.body));
    console.log(
      JSON.stringify({
        case: "H05",
        registry_and_root: true,
        errors: [unregistered.code, missingTask.code],
      }),
    );
  } finally {
    probe.restore();
    await f.close();
  }
}, 45_000);

function seedMarker(ledger: ReturnType<typeof cacheFixture>["ledger"], title: string) {
  ledger.recordBlocker({
    task_id: cacheTask,
    action: "open",
    blocker_id: "scope-marker",
    summary: title + " opening",
  });
}

test("H05 a root replaced during a cold read cannot return or seed the stale projection", async () => {
  const f = httpFixture();
  const alpha = cacheFixture(f, "alpha");
  const beta = f.workspace("beta");
  alpha.seed(cacheTask);
  openTask(beta.ledger!, cacheTask, "Current replacement");
  f.registry();
  const server = f.start();
  const path = cacheDetail(cacheTask, "alpha");
  let switched = false;
  const probe = gitProbe((argv) => {
    if (switched || argv[2] !== alpha.app.dir) return;
    switched = true;
    renameSync(alpha.root, alpha.root + ".old");
    renameSync(beta.path, alpha.root);
  });
  try {
    expect(await f.json(server, path, 503)).toEqual({ error: unreadable });
    expect(switched).toBe(true);
    const current = await f.json<{ instances: { id: string }[] }>(server, "/api/instances");
    expect(current.instances.map(({ id }) => id)).toEqual(["alpha"]);
    const next = await sample<TaskDetail>(f, server, path, probe);
    expect(next.body.task.title).toBe("Current replacement");
    expect(next.body.task_repos).toEqual([]);
    expect((await sample<TaskDetail>(f, server, path, probe)).body).toEqual(next.body);
    expect(await f.json(server, cacheDetail(cacheTask, "beta"), 404)).toEqual({ error: unregistered });
    console.log(
      JSON.stringify({ case: "H05", in_flight_root_change: true, stale_status: 503, current_status: 200 }),
    );
  } finally {
    probe.restore();
    await f.close();
  }
}, 45_000);

const capacity = 64;

test("H05 projection storage applies its finite entry bound in least-recently-used order", async () => {
  const f = httpFixture();
  const w = f.workspace("capacity");
  const ledger = w.ledger!;
  const timer = spyOn(globalThis, "setTimeout");
  const interval = spyOn(globalThis, "setInterval");
  const cache = new ProjectionCache();
  const read = (index: number) =>
    ledger.db.transaction(() => cache.read(ledger, "test-db", String(index), undefined, () => index))();
  try {
    for (let index = 0; index < capacity; index++) {
      const entry = read(index);
      expect(entry.hit).toBe(false);
      entry.publish();
    }
    expect(read(0).hit).toBe(true);
    read(capacity).publish();
    const cold: number[] = [];
    for (let index = 0; index <= capacity; index++) {
      const entry = read(index);
      expect(entry.value).toBe(index);
      if (!entry.hit) cold.push(index);
    }
    expect(cold).toEqual([1]);
    expect(read(1).hit).toBe(false);

    const outdated = read(capacity + 1);
    cache.invalidate();
    outdated.publish();
    expect(read(capacity + 1).hit).toBe(false);
    await Bun.sleep(5);
    expect(timer).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
    console.log(JSON.stringify({ case: "H05", capacity, evicted: cold[0], outdated_publish_blocked: true }));
  } finally {
    cache.close();
    timer.mockRestore();
    interval.mockRestore();
    await f.close();
  }
});

test("H05 public GET keeps the touched task warm and recomputes the least-recently-used task", async () => {
  const f = httpFixture();
  const w = cacheFixture(f);
  const survivor = "lru-survivor";
  const evicted = "lru-evicted";
  w.seed(survivor);
  w.ledger.openTask({ task_id: evicted, title: evicted, endpoint: "push", depth: "targeted" });
  const mounts = [w.app, w.api].map((source) => {
    const mount = { ...source, branch: evicted, dir: join(w.root, source.repo + "-" + evicted) };
    w.git(source.dir, "worktree", "add", "-b", mount.branch, mount.dir, mount.head);
    w.attach(evicted, mount);
    return mount;
  });
  const freeze = w.freeze(evicted, ["*.test"]);
  for (const mount of mounts) w.evidence(evicted, freeze, mount);
  for (let index = 2; index <= capacity; index++) openTask(w.ledger, "lru-filler-" + index);
  f.registry();
  const server = f.start();
  const probe = gitProbe();
  const read = (task: string) => sample<TaskDetail>(f, server, cacheDetail(task), probe);
  try {
    const originalSurvivor = await read(survivor);
    expect(originalSurvivor.git.length).toBeGreaterThan(0);
    const original = await read(evicted);
    expect(original.git.length).toBeGreaterThan(0);
    for (const { body } of [originalSurvivor, original]) {
      expect(body.task.status).toBe("OPEN");
      expect(body.stages.map(({ state }) => state)).toEqual(["pass", "pass", "pass", "insufficient"]);
    }
    for (let index = 2; index < capacity; index++) await read("lru-filler-" + index);
    expect((await read(survivor)).git).toHaveLength(0);
    await read("lru-filler-" + capacity);
    const kept = await read(survivor);
    expect(kept.git).toHaveLength(0);
    expect(kept.body).toEqual(originalSurvivor.body);
    const next = await read(evicted);
    expect(next.git.length).toBeGreaterThan(0);
    expect(next.body).toEqual(original.body);
    expect((await read(evicted)).git).toHaveLength(0);
    console.log(JSON.stringify({ case: "H05", kept_git: kept.git.length, evicted_git: next.git.length }));
  } finally {
    probe.restore();
    await f.close();
  }
}, 45_000);
