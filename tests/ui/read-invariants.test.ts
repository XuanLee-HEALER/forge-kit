import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { withImmediateTx } from "../../src/ledger/base/transactions";
import { isolateHome } from "../helpers/hermetic";
import { LedgerProbe } from "../../src/ui/projections/ledger-probe";
import { materialize, MaterializeCache } from "../../src/ui/projections/materialize";
import { ProjectionInputs } from "../../src/ui/projections/projection-witness";
import { anchorVersion, fixedAnchors } from "../../src/ui/read-model/anchors";
import { httpFixture, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";
import { subscribe } from "./sse-fixture";

isolateHome();

function distribution(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    samples,
    min: sorted[0],
    p50: sorted[49],
    p95: sorted[94],
    max: sorted.at(-1),
    over_ms: samples.filter((ms) => ms >= 1).length,
  };
}

test("A06 revision sampling uses a fixed query plan with a hundredfold real event history", async () => {
  const f = httpFixture();
  try {
    let expectedStatCount: number | undefined;
    for (const count of [100, 10000]) {
      const w = projectionFixture(f, "history-" + count).workspace;
      const l = w.ledger!;
      openTask(l, "active");
      openTask(l, "history");
      withImmediateTx(l.db, () => {
        for (let i = 0; i < count - 2; i++)
          l.recordDecision({ task_id: "history", key: "decision-" + i, summary: "Fixture decision" });
      });
      l.cancelTask({ task_id: "history", reason: "Fixture archive" });
      // Both databases have precisely one identical active task. The terminal task
      // has been populated through normal hash-chained Ledger operations.
      expect(l.db.query("SELECT COUNT(*) AS n FROM events WHERE task_id='history'").get()).toEqual({
        n: count,
      });
      expect(l.verify("history")).toMatchObject({ ok: true, checked_events: count });
      const perfProbe = new LedgerProbe();
      const samples = { revision: [] as number[], files: [] as number[] };
      const gitAnchors = ["HEAD", "refs/heads/feature", "packed-refs"].map((file) =>
        join(w.path, "app/.git", file),
      );
      const paths = [...fixedAnchors(w.path), ...gitAnchors];
      try {
        perfProbe.sample(w.path, "active");
        anchorVersion(paths);
        for (let i = 0; i < 100; i++) {
          const start = performance.now();
          perfProbe.sample(w.path, "active");
          samples.revision.push(performance.now() - start);
          const fileStart = performance.now();
          anchorVersion(paths);
          samples.files.push(performance.now() - fileStart);
        }
      } finally {
        perfProbe.close();
      }
      console.log(
        JSON.stringify({
          case: "A06",
          mode: "uninstrumented",
          history_events: count,
          anchor_count: paths.length,
          revision: distribution(samples.revision),
          files: distribution(samples.files),
        }),
      );
      const probe = new LedgerProbe();
      const query = spyOn(Database.prototype, "query");
      const stat = spyOn(fs, "lstatSync");
      const sqlSamples: number[] = [];
      const fileSamples: number[] = [];
      try {
        const initial = probe.sample(w.path, "active");
        query.mockClear();
        stat.mockClear();
        const anchors = fixedAnchors(w.path);
        for (let i = 0; i < 100; i++) {
          const start = performance.now();
          const sampled = probe.sample(w.path, "active");
          sqlSamples.push(performance.now() - start);
          expect(sampled).toEqual(initial);
          const fileStart = performance.now();
          anchorVersion(anchors);
          fileSamples.push(performance.now() - fileStart);
        }
        const statements = query.mock.calls.map(([sql]) => sql);
        expect(statements).toHaveLength(300);
        const unique = [...new Set(statements)].sort();
        expect(unique).toEqual(["PRAGMA data_version", "SELECT 1 AS present FROM tasks WHERE task_id = ?"]);
        const statCount = stat.mock.calls.length;
        const plans = unique.map((sql) => ({
          sql,
          plan: l.db.query("EXPLAIN QUERY PLAN " + sql).all(...(sql.includes("?") ? ["active"] : [])),
        }));
        expect(plans[1].plan).toEqual([
          expect.objectContaining({
            detail: expect.stringMatching(/SEARCH tasks USING .*INDEX.*task_id=\?/),
          }),
        ]);
        expect(plans[0].plan).toEqual([]);
        console.log(
          JSON.stringify({
            case: "A06",
            mode: "instrumented",
            history_events: count,
            statements: statements.length,
            metadata_calls: statCount,
            anchor_count: anchors.length,
            plans,
            revision: distribution(sqlSamples),
            files: distribution(fileSamples),
          }),
        );
        expect(statCount).toBeLessThan(3000);
        expectedStatCount ??= statCount;
        expect(statCount).toBe(expectedStatCount);
      } finally {
        stat.mockRestore();
        query.mockRestore();
        probe.close();
      }
    }
  } finally {
    await f.close();
  }
}, 120000);

test("A05/A06 real materialization executes Git and heavy file work outside SQLite transactions and does not recursively enumerate Git", async () => {
  const f = httpFixture();
  const w = projectionFixture(f);
  w.open("active");
  w.evidence("active", w.freeze("active"));
  w.sync("active");
  const transactions = new Set<Database>();
  const original = Database.prototype.query;
  const close = Database.prototype.close;
  const query = spyOn(Database.prototype, "query").mockImplementation(function <
    T,
    P extends SQLQueryBindings | SQLQueryBindings[],
  >(this: Database, sql: string) {
    if (this !== w.ledger.db) transactions.add(this);
    return (original<T, P>).call(this, sql);
  } as typeof original);
  const closed = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    ...args: Parameters<typeof close>
  ) {
    transactions.delete(this);
    return Reflect.apply(close, this, args);
  });
  const gitCalls: boolean[] = [];
  const ioCalls: boolean[] = [];
  const gitDirectories: string[] = [];
  const originalSpawn = Bun.spawnSync;
  const spawn = spyOn(Bun, "spawnSync").mockImplementation((...args) => {
    if (Array.isArray(args[0]) && args[0][0] === "git")
      gitCalls.push([...transactions].some((db) => db.inTransaction));
    return Reflect.apply(originalSpawn, Bun, args);
  });
  const originalRead = fs.readFileSync;
  const read = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof originalRead>) => {
    if (transactions.size) ioCalls.push([...transactions].some((db) => db.inTransaction));
    return Reflect.apply(originalRead, fs, args);
  }) as typeof originalRead);
  const originalReaddir = fs.readdirSync;
  const ls = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof originalReaddir>) => {
    if (String(args[0]).includes("/.git"))
      gitDirectories.push(String(args[0]).slice(String(args[0]).indexOf("/.git")));
    if (transactions.size) ioCalls.push([...transactions].some((db) => db.inTransaction));
    return Reflect.apply(originalReaddir, fs, args);
  }) as typeof originalReaddir);
  try {
    function inspect() {
      const inputs = new ProjectionInputs();
      const result = inputs.collect(() => materialize(f.entries[0], "task", { taskId: "active" }));
      expect(result).toHaveProperty("task.task_id", "active");
      expect(inputs.anchorPaths().length).toBeGreaterThan(0);
      return inputs.anchorPaths().length;
    }
    const before = inspect();
    // Populate deep, irrelevant reference/log directories without changing the
    // checked-out branch or any of its actual metadata.
    for (let i = 0; i < 200; i++) {
      writeFixtureFile(join(w.app.dir, ".git/logs/irrelevant", String(i), "log"), "Fixture log");
    }
    const after = inspect();
    expect(after).toBe(before);
    expect(gitCalls.length).toBeGreaterThan(0);
    expect(ioCalls.length).toBeGreaterThan(0);
    expect(gitCalls).not.toContain(true);
    expect(ioCalls).not.toContain(true);
    expect(gitDirectories).toEqual([]);
    console.log(
      JSON.stringify({
        case: "A05/A06",
        git: gitCalls.length,
        heavy_io: ioCalls.length,
        git_enumerations: gitDirectories.length,
        anchors: [before, after],
      }),
    );
  } finally {
    ls.mockRestore();
    read.mockRestore();
    spawn.mockRestore();
    closed.mockRestore();
    query.mockRestore();
    await f.close();
  }
}, 30000);

test("A07 archived summaries replay only selected tasks and survive page and overview changes until their own sequence changes", async () => {
  const f = httpFixture();
  const w = f.workspace("archive");
  const ledger = w.ledger!;
  const instance = f.entries[0];
  const cache = new MaterializeCache();
  const original = Database.prototype.query;
  const replays: string[] = [];
  const query = spyOn(Database.prototype, "query").mockImplementation(function <
    T,
    P extends SQLQueryBindings | SQLQueryBindings[],
  >(this: Database, sql: string) {
    const statement = (original<T, P>).call(this, sql);
    if (
      sql.includes("SELECT task_id, seq, actor, ts, repo, branch, sha, event_type, payload_json FROM events")
    ) {
      const all = statement.all.bind(statement);
      statement.all = ((...args: Parameters<typeof statement.all>) => {
        replays.push(String(args[0]));
        return all(...args);
      }) as typeof statement.all;
    }
    return statement;
  } as typeof original);
  const close = (task_id: string, summary: string) =>
    ledger.closeTask({
      task_id,
      summary,
      archive: false,
      forceIncomplete: true,
      forceReason: summary,
    });
  function page(q: string) {
    return materialize(instance, "archived", { limit: 1, cursor: 0, q }, cache) as {
      archived_tasks: { task_id: string; closure: unknown }[];
      total: number;
    };
  }
  try {
    openTask(ledger, "active");
    for (const id of ["archived-a", "archived-b", "archived-c"]) {
      openTask(ledger, id);
      close(id, "Original " + id);
    }
    replays.length = 0;
    for (const resource of ["home", "workspace"] as const) {
      const result = materialize(instance, resource, { version: "fixture-version" }, cache);
      expect(result).toHaveProperty("archived_count", 3);
      expect(replays.every((id) => id === "active")).toBe(true);
      replays.length = 0;
    }
    const a = page("archived-a");
    expect(a.total).toBe(1);
    expect(a.archived_tasks.map(({ task_id }) => task_id)).toEqual(["archived-a"]);
    expect(replays.splice(0)).toEqual(["archived-a"]);
    const b = page("archived-b");
    expect(b.archived_tasks.map(({ task_id }) => task_id)).toEqual(["archived-b"]);
    expect(replays.splice(0)).toEqual(["archived-b"]);
    expect(page("archived-a")).toEqual(a);
    expect(replays).toEqual([]);
    const overview = materialize(instance, "overview", { version: "fixture-version" }, cache);
    expect(overview).toHaveProperty("archived_tasks", expect.any(Array));
    expect((overview as { archived_tasks: unknown[] }).archived_tasks).toHaveLength(3);
    expect(replays.splice(0).filter((id) => id !== "active")).toEqual(["archived-c"]);
    materialize(instance, "overview", { version: "fixture-version" }, cache);
    expect(replays.splice(0).filter((id) => id !== "active")).toEqual([]);
    const seq = (id: string) =>
      ledger.db
        .query<{ seq: number }, [string]>("SELECT MAX(seq) AS seq FROM events WHERE task_id=?")
        .get(id)!.seq;
    const before = seq("archived-a");
    ledger.reopenTask({ task_id: "archived-a", reason: "Fixture sequence advance" });
    close("archived-a", "New closure");
    expect(seq("archived-a")).toBeGreaterThan(before);
    replays.length = 0;
    expect(page("archived-a").archived_tasks[0].closure).not.toEqual(a.archived_tasks[0].closure);
    expect(replays.splice(0)).toEqual(["archived-a"]);
    expect(page("archived-b")).toEqual(b);
    expect(replays).toEqual([]);
    const replacement = w.dbPath + ".next";
    ledger.db.run("VACUUM INTO ?", [replacement]);
    const previousInode = fs.statSync(w.dbPath).ino;
    ledger.closeDb();
    fs.renameSync(replacement, w.dbPath);
    expect(fs.statSync(w.dbPath).ino).not.toBe(previousInode);
    expect(page("archived-b")).toEqual(b);
    expect(replays.splice(0)).toEqual(["archived-b"]);
    console.log(
      JSON.stringify({
        case: "A07",
        initial_page_replays: 1,
        overview_new_replays: 1,
        unchanged_page_replays: 0,
        advanced_task_replays: 1,
        replacement_replays: 1,
      }),
    );
  } finally {
    query.mockRestore();
    await f.close();
  }
}, 30000);

test("A06 active SSE observation never registers recursive Git watches", async () => {
  const f = httpFixture();
  const w = projectionFixture(f);
  w.open("active");
  w.evidence("active", w.freeze("active"));
  w.sync("active");
  f.registry();
  const watchers = spyOn(fs, "watch");
  const server = f.start();
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  try {
    stream = await subscribe(server, "gates", undefined, "active");
    const path = taskPath("gates", "active") + "/workflow";
    expect((await f.exchange(server, path)).status).toBe(200);
    const deadline = Date.now() + 5000;
    while (!watchers.mock.calls.some(([path]) => String(path).includes("/ledger"))) {
      expect(Date.now()).toBeLessThan(deadline);
      await Bun.sleep(25);
    }
    const calls = () =>
      watchers.mock.calls.map(([path, options]) => ({
        git: String(path).includes("/.git"),
        recursive: typeof options === "object" && !!(options as { recursive?: boolean } | null)?.recursive,
      }));
    const before = calls();
    for (let i = 0; i < 200; i++)
      writeFixtureFile(join(w.app.dir, ".git/logs/irrelevant", String(i), "log"), "Fixture log");
    await Bun.sleep(1100);
    expect((await f.exchange(server, path)).status).toBe(200);
    const after = calls();
    expect(after.filter(({ git }) => git)).toEqual(before.filter(({ git }) => git));
    expect(after.filter(({ git, recursive }) => git && recursive)).toEqual([]);
    expect(before.length).toBeGreaterThan(0);
    console.log(
      JSON.stringify({
        case: "A06",
        watch_registrations: [before.length, after.length],
        git_watch_registrations: after.filter(({ git }) => git).length,
        recursive_git_watches: 0,
      }),
    );
  } finally {
    await stream?.close();
    watchers.mockRestore();
    await f.close();
  }
}, 30000);
