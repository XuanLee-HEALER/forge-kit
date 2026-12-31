import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { childClosure } from "../../src/ledger/child-facts/children";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import type { Ledger } from "../../src/ledger/store";
import type { EventRecord, TaskStatus } from "../../src/ledger/base/types";
import { isolateHome } from "../helpers/hermetic";
import { fixtureTime, httpFixture, instancePath, openTask, taskPath } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";
import { gitProbe } from "./projection-cache-fixture";
import { noMarkers } from "./session-fixture";
import { externalWriter, subscribe } from "./sse-fixture";

isolateHome();

type Counts = { child_count: number; open_child_count: number; pending_absorb_count: number };
type Identity = { task_id: string; title: string; status: TaskStatus };
type Child = Identity & {
  endpoint: string;
  created_at: string;
  closed_at: string | null;
  absorbed: string[];
  discarded: string[];
  pending: string[];
  pending_without_repos: boolean;
};
type Card = Identity & Counts & { parent_task_id: string | null };
type Overview = { active_tasks: Card[]; archived_tasks: Card[] };
type Detail = {
  task: Identity & { parent_task_id: string | null };
  parent: Identity | null;
  children: Child[];
};

const parentId = "parent";
const openParent = (ledger: Ledger, id: string, title: string, endpoint = "local") =>
  ledger.openTask({ task_id: id, title, endpoint, depth: "targeted", session_id: id + "-session" }).task;
const openChild = (ledger: Ledger, id: string, parent = parentId, title = id) =>
  ledger.openTask({
    task_id: id,
    title,
    parent_task_id: parent,
    endpoint: "local",
    depth: "targeted",
  }).task;

function close(ledger: Ledger, task_id: string) {
  ledger.closeTask({ task_id, archive: false, forceIncomplete: true, forceReason: "Fixture closure" });
  return childClosure(ledger, task_id)!;
}

/** Record the same closure witness stored by the ledger disposition transaction. */
function disposition(
  ledger: Ledger,
  closure: EventRecord,
  repos: string[],
  type: "CHILD_ABSORBED" | "CHILD_DISCARDED",
  witness: Pick<EventRecord, "seq" | "entry_hash"> = closure,
  parent = parentId,
) {
  return appendEventInTx(ledger.db, {
    task_id: parent,
    event_type: type,
    actor: "tool",
    payload: {
      child_id: closure.task_id,
      close_seq: witness.seq,
      close_hash: witness.entry_hash,
      repos,
      ...(type === "CHILD_DISCARDED" && { reason: "Fixture disposition" }),
    },
  });
}

test("H02 hot relationship and cost responses follow instance registration and task membership", async () => {
  const f = httpFixture();
  try {
    const alpha = f.workspace("alpha");
    const bravo = f.workspace("bravo");
    const [entryA, entryB] = f.entries;
    for (const [w, label] of [
      [alpha, "Alpha family"],
      [bravo, "Bravo family"],
    ] as const) {
      openParent(w.ledger!, parentId, label);
      openChild(w.ledger!, label.split(" ")[0].toLowerCase() + "-child", parentId, label + " child");
    }
    openTask(bravo.ledger!, "bravo-private");
    f.registry();
    const server = f.start();
    const paths = (id: string) => [instancePath(id) + "/overview", taskPath(id, parentId)];
    const read = async (id: string, title: string, child: string) => {
      const list = await Promise.all(paths(id).map((path) => f.exchange(server, path)));
      const [overview, detail] = list;
      expect(overview.headers["x-forge-binding"]).toEqual(expect.any(String));
      expect(detail.headers["x-forge-binding"]).toBe(overview.headers["x-forge-binding"]);
      expect((JSON.parse(overview.body) as Overview).active_tasks).toContainEqual(
        expect.objectContaining({ task_id: parentId, title, child_count: 1 }),
      );
      expect((JSON.parse(detail.body) as Detail).children).toEqual([
        expect.objectContaining({ task_id: child, title: title + " child" }),
      ]);
      for (const response of list) {
        expect(response.status).toBe(200);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.body).not.toContain(
          id === "bravo" || title.startsWith("Bravo") ? "Alpha family" : "Bravo family",
        );
      }
      return overview.headers["x-forge-binding"];
    };
    const initial = await read("alpha", "Alpha family", "alpha-child");
    const other = await read("bravo", "Bravo family", "bravo-child");
    expect(other).not.toBe(initial);
    expect(await read("alpha", "Alpha family", "alpha-child")).toBe(initial);

    const cost = taskPath("alpha", parentId) + "/cost";
    expect((await f.exchange(server, cost)).status).toBe(200);
    for (const [request, status, code] of [
      [{ host: "external.invalid" }, 403, "forbidden"],
      [{ origin: "https://external.invalid" }, 403, "forbidden"],
      [{ method: "POST" }, 405, "method_not_allowed"],
    ] as const) {
      const denied = await f.exchange(server, cost, request);
      expect(denied.status).toBe(status);
      expect(JSON.parse(denied.body)).toMatchObject({ error: { code, retryable: false } });
      noMarkers(denied.body, ["Alpha family", "alpha-child", "Bravo family"]);
    }
    for (const suffix of ["", "/cost"]) {
      const error = await f.json(server, taskPath("alpha", "bravo-private") + suffix, 404);
      expect(error).toMatchObject({ error: { code: "not_found", retryable: false } });
    }

    f.registry([entryB]);
    for (const path of [...paths("alpha"), cost]) {
      const denied = await f.exchange(server, path);
      expect(denied.status).toBe(404);
      expect(JSON.parse(denied.body)).toMatchObject({ error: { code: "not_found", retryable: false } });
      noMarkers(denied.body, ["Alpha family", "alpha-child", "evidence_summary", "rollup"]);
    }
    f.registry([{ ...entryA, root: entryB.root }]);
    expect(await read("alpha", "Bravo family", "bravo-child")).not.toBe(initial);
    const rebound = await f.exchange(server, cost);
    expect(rebound.status).toBe(200);
    noMarkers(rebound.body, ["Alpha family", "alpha-child"]);
    for (const suffix of ["", "/cost"])
      expect(await f.json(server, taskPath("alpha", "alpha-child") + suffix, 404)).toMatchObject({
        error: { code: "not_found", retryable: false },
      });
  } finally {
    await f.close();
  }
});

function seedRelationships(ledger: Ledger) {
  openParent(ledger, parentId, "Parent project");
  openChild(ledger, "child-open");
  openChild(ledger, "child-handoff");
  openChild(ledger, "child-repos", parentId, "Closed with repositories");
  openChild(ledger, "child-empty");
  openChild(ledger, "child-cancelled");
  // Archived mount metadata remains usable after the original checkouts are gone.
  const mount = (task_id: string, repo: string) =>
    ledger.db
      .query(
        "INSERT INTO task_repos (task_id,repo,branch,base_sha,head_sha,attached_at) VALUES (?,?,'fixture',?,?,?)",
      )
      .run(task_id, repo, "a".repeat(40), "b".repeat(40), fixtureTime);
  mount("child-open", "active");
  for (const repo of ["absorbed", "discarded", "waiting-a", "waiting-b"]) mount("child-repos", repo);
  // Reproduce a historical handoff without running an external delivery action.
  ledger.db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id='child-handoff'").run();
  const closed = appendEventInTx(
    ledger.db,
    {
      task_id: "child-repos",
      event_type: "TASK_CLOSED",
      actor: "tool",
      ts: fixtureTime,
      payload: { closed_repos: ledger.getTaskRepos("child-repos") },
    },
    () => {
      ledger.db
        .query("UPDATE tasks SET status='CLOSED', closed_at=? WHERE task_id='child-repos'")
        .run(fixtureTime);
    },
  );
  const empty = close(ledger, "child-empty");
  ledger.cancelTask({ task_id: "child-cancelled", reason: "Fixture cancellation" });
  disposition(ledger, closed, ["absorbed"], "CHILD_ABSORBED");
  disposition(ledger, closed, ["discarded"], "CHILD_DISCARDED");
  disposition(ledger, closed, ["waiting-a"], "CHILD_ABSORBED", { ...closed, seq: closed.seq - 1 });
  disposition(ledger, closed, ["waiting-b"], "CHILD_DISCARDED", { ...closed, entry_hash: "stale-witness" });
  // The closure snapshot is authoritative even if historical active mount rows subsequently disappear.
  ledger.db.query("DELETE FROM task_repos WHERE task_id='child-repos' AND repo='waiting-b'").run();
  ledger.db.query("UPDATE tasks SET created_at=? WHERE parent_task_id=?").run(fixtureTime, parentId);
  ledger.db.query("UPDATE tasks SET created_at=? WHERE task_id='child-open'").run("2025-12-31T00:00:00.000Z");
  return empty;
}

test("H03 overview and detail keep exact cross-table counts and current closure dispositions", async () => {
  const f = httpFixture();
  try {
    const { ledger } = f.workspace("family");
    const fixture = ledger!;
    const empty = seedRelationships(fixture);
    openParent(fixture, "archive-parent", "Archived parent");
    openChild(fixture, "archive-child", "archive-parent");
    const archivedChild = close(fixture, "archive-child");
    disposition(fixture, archivedChild, [], "CHILD_DISCARDED", archivedChild, "archive-parent");
    close(fixture, "archive-parent");
    openTask(fixture, "standalone");
    openTask(fixture, "orphan");
    // Simulate a historical incomplete relationship without weakening production foreign keys.
    fixture.db.run("PRAGMA foreign_keys=OFF");
    try {
      fixture.db.query("UPDATE tasks SET parent_task_id='unknown-parent' WHERE task_id='orphan'").run();
    } finally {
      fixture.db.run("PRAGMA foreign_keys=ON");
    }
    f.registry();
    const server = f.start();
    const overview = () => f.json<Overview>(server, instancePath("family") + "/overview");
    const detail = (id: string) => f.json<Detail>(server, taskPath("family", id));

    const list = await overview();
    expect(list.active_tasks.find(({ task_id }) => task_id === parentId)).toMatchObject({
      parent_task_id: null,
      child_count: 5,
      open_child_count: 2,
      pending_absorb_count: 2,
    });
    expect(
      list.active_tasks
        .filter(({ parent_task_id }) => parent_task_id === parentId)
        .map(({ status }) => status)
        .sort(),
    ).toEqual(["HANDED_OFF", "OPEN"]);
    expect(
      list.archived_tasks
        .filter(({ parent_task_id }) => parent_task_id === parentId)
        .map(({ status }) => status)
        .sort(),
    ).toEqual(["CANCELLED", "CLOSED", "CLOSED"]);
    expect(list.archived_tasks.find(({ task_id }) => task_id === "archive-parent")).toMatchObject({
      child_count: 1,
      open_child_count: 0,
      pending_absorb_count: 0,
    });
    const first = await detail(parentId);
    const expected = (task_id: string, overrides: Partial<Child> = {}): Child => {
      const row = fixture.getTask(task_id)!;
      return {
        task_id,
        title: row.title,
        status: row.status,
        endpoint: "local",
        created_at: row.created_at,
        closed_at: row.closed_at,
        absorbed: [],
        discarded: [],
        pending: [],
        pending_without_repos: false,
        ...overrides,
      };
    };
    expect(first.parent).toBeNull();
    expect(first.children).toEqual([
      expected("child-open", { pending: ["active"] }),
      expected("child-cancelled"),
      expected("child-empty", { pending_without_repos: true }),
      expected("child-handoff"),
      expected("child-repos", {
        absorbed: ["absorbed"],
        discarded: ["discarded"],
        pending: ["waiting-a", "waiting-b"],
      }),
    ]);
    expect((await detail("child-repos")).parent).toEqual({
      task_id: parentId,
      title: "Parent project",
      status: "OPEN",
    });
    expect((await detail("archive-child")).parent).toEqual({
      task_id: "archive-parent",
      title: "Archived parent",
      status: "CLOSED",
    });
    expect((await detail("orphan")).task.parent_task_id).toBe("unknown-parent");
    expect((await detail("orphan")).parent).toBeNull();
    expect((await detail("standalone")).children).toEqual([]);
    expect((await detail(parentId)).children).toEqual(first.children);
    disposition(fixture, empty, [], "CHILD_DISCARDED");
    expect((await detail(parentId)).children.find(({ task_id }) => task_id === "child-empty")).toEqual(
      expected("child-empty"),
    );
    expect(
      (await overview()).active_tasks.find(({ task_id }) => task_id === parentId)?.pending_absorb_count,
    ).toBe(1);
    expect(existsSync(f.calls)).toBe(false);
  } finally {
    await f.close();
  }
});

test("H04 parent and child snapshots refresh across closure, partial disposition and a transient read lock", async () => {
  const f = httpFixture();
  const probe = gitProbe();
  const streams: Awaited<ReturnType<typeof subscribe>>[] = [];
  let blocker: Database | undefined;
  try {
    const w = projectionFixture(f, "family");
    const other = f.workspace("unrelated");
    openTask(other.ledger!, "other-task");
    w.ledger.db.run("PRAGMA journal_mode=DELETE");
    openParent(w.ledger, parentId, "Parent project", "push");
    const parentMount = { ...w.app, branch: "parent-branch" };
    w.git(w.app.dir, "switch", "-c", parentMount.branch);
    w.attach(parentId, parentMount);
    openChild(w.ledger, "changing-child");
    // The child starts at the parent's candidate, the actual fork point.
    w.attach("changing-child", { ...w.app, base: parentMount.head });
    const api = w.clone();
    w.attach("changing-child", api);
    const freeze = w.freeze(parentId);
    f.registry();
    const server = f.start();
    const worktree = () =>
      [w.app, api].map(({ dir }) => ({
        refs: w.git(dir, "show-ref"),
        index: readFileSync(join(dir, ".git/index")),
        status: w.git(dir, "--no-optional-locks", "status", "--porcelain"),
      }));
    const before = worktree();
    const route = (task: string) => taskPath("family", task);
    const detail = (task: string) => f.json<Detail>(server, route(task));
    const counts = async () =>
      (await f.json<Overview>(server, instancePath("family") + "/overview")).active_tasks.find(
        ({ task_id }) => task_id === parentId,
      );
    expect(await counts()).toMatchObject({ child_count: 1, open_child_count: 1, pending_absorb_count: 0 });
    expect((await detail(parentId)).children[0]).toMatchObject({ status: "OPEN", pending: ["api", "app"] });
    expect((await detail("changing-child")).parent).toMatchObject({ status: "OPEN" });
    probe.reset();
    await counts();
    await detail(parentId);
    await detail("changing-child");
    expect(probe.commands).toHaveLength(0);
    expect(worktree()).toEqual(before);

    const familyStream = await subscribe(server, "family");
    const otherStream = await subscribe(server, "unrelated");
    streams.push(familyStream, otherStream);
    await familyStream.next("snapshot.required");
    await otherStream.next("snapshot.required");
    const closure = close(w.ledger, "changing-child");
    await familyStream.next("ledger.milestone", (data) => data.event_type === "TASK_CLOSED");
    expect(await counts()).toMatchObject({ child_count: 1, open_child_count: 0, pending_absorb_count: 1 });
    expect((await detail("changing-child")).task.status).toBe("CLOSED");
    expect((await detail(parentId)).children[0]).toMatchObject({ status: "CLOSED", pending: ["api", "app"] });

    disposition(w.ledger, closure, [api.repo], "CHILD_DISCARDED");
    w.evidence(parentId, freeze, parentMount);
    blocker = new Database(w.workspace.dbPath);
    blocker.run("BEGIN EXCLUSIVE");
    externalWriter(
      f,
      other.path,
      'ledger.recordDecision({task_id: "other-task", key: "while-busy", summary: "Independent change"});',
    );
    await otherStream.next("ledger.milestone", (data) => data.task_id === "other-task");
    const stale = await f.exchange(server, route(parentId));
    expect(stale.status).toBe(200);
    expect(JSON.parse(stale.body)).toMatchObject({
      freshness: { stale: true, refreshing: false, refreshed_at: expect.any(String) },
      children: [expect.objectContaining({ pending: ["api", "app"], status: "CLOSED" })],
    });
    blocker.run("ROLLBACK");
    const recovered = await f.json<
      Detail & { evidence_summary: { review: { state: string; pass_count: number } } }
    >(server, route(parentId));
    expect(recovered.children[0]).toMatchObject({ discarded: ["api"], pending: ["app"], status: "CLOSED" });
    expect(recovered.evidence_summary.review).toMatchObject({ state: "fresh", pass_count: 1 });
    expect(await detail(parentId)).toEqual(recovered);
    expect((await detail("changing-child")).parent?.task_id).toBe(parentId);
  } finally {
    blocker?.close();
    await Promise.all(streams.map((stream) => stream.close()));
    probe.restore();
    await f.close();
  }
}, 20_000);
