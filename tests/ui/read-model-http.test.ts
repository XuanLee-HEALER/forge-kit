import { expect, test } from "bun:test";
import { httpFixture, instancePath, openTask, taskPath } from "./http-fixture";

type Freshness = { stale: boolean; refreshing: boolean; refreshed_at: string | null };
type Fresh = { freshness: Freshness };
type Card = { task_id: string; title: string; status: string; nodes: Record<string, unknown> };
type Home = {
  instances: (Fresh & {
    id: string;
    binding: string;
    health: { status: string };
    active_tasks: Card[];
    archived_count: number;
    attention_count: number;
  })[];
};
type Workspace = Fresh & {
  health: unknown;
  attention: unknown[];
  active_tasks: Card[];
  archived_count: number;
};
type ArchivePage = Fresh & {
  archived_tasks: { task_id: string; title: string; status: string }[];
  total: number;
  next_cursor: number | null;
};

function fresh(value: Fresh) {
  expect(value.freshness).toEqual({
    stale: expect.any(Boolean),
    refreshing: expect.any(Boolean),
    refreshed_at: value.freshness.refreshed_at === null ? null : expect.any(String),
  });
  if (value.freshness.refreshed_at === null) return false;
  expect(Number.isFinite(Date.parse(value.freshness.refreshed_at))).toBe(true);
  return !value.freshness.stale && !value.freshness.refreshing;
}

async function converged<T>(
  f: ReturnType<typeof httpFixture>,
  server: ReturnType<typeof f.start>,
  path: string,
  ready: (payload: T) => boolean,
) {
  const end = performance.now() + 15000;
  do {
    const result = await f.json<T>(server, path);
    if (ready(result)) return result;
    await Bun.sleep(25);
  } while (performance.now() < end);
  throw new Error("Read model did not converge: " + path);
}

test("N01/N02/N03/N05 home, workspace, blueprint and workflow share live facts and isolate bindings", async () => {
  const f = httpFixture();
  try {
    const alpha = f.workspace("alpha");
    const beta = f.workspace("beta");
    f.workspace("broken", { missing: true });
    const secret = "READ_MODEL_SYNTHETIC_SECRET";
    const shared = openTask(alpha.ledger!, "shared-task", "Alpha API_TOKEN=" + secret).task;
    alpha.ledger!.recordBlocker({
      task_id: shared.task_id,
      action: "open",
      blocker_id: "fixture-blocker",
      summary: "Needs action",
    });
    openTask(beta.ledger!, shared.task_id, "Beta task");
    const terminal = openTask(alpha.ledger!, "archive-task").task;
    alpha.ledger!.cancelTask({ task_id: terminal.task_id, reason: "Fixture" });
    f.registry();
    const server = f.start();
    const workspaceRoute = instancePath("alpha") + "/workspace";
    const home = await converged<Home>(f, server, "/api/home", ({ instances }) => {
      expect(instances.map(({ id }) => id)).toEqual(["alpha", "beta", "broken"]);
      return fresh(instances[0]) && fresh(instances[1]);
    });
    const [a, b, broken] = home.instances;
    expect(structuredClone(a)).toMatchObject({
      id: "alpha",
      name: "alpha",
      root: expect.any(String),
      online: true,
      kit_version: expect.any(String),
      unavailable_reason: null,
      binding: expect.any(String),
      archived_count: 1,
      attention_count: 1,
    });
    expect(structuredClone(b)).toMatchObject({ id: "beta", online: true, archived_count: 0 });
    expect(b.binding).not.toBe(a.binding);
    expect(structuredClone(broken)).toMatchObject({ unavailable_reason: expect.any(String) });
    expect(broken.health.status).not.toBe("healthy");
    const homeResponse = await f.exchange(server, "/api/home");
    expect(homeResponse.headers["x-forge-binding"]).toBe(
      home.instances.map(({ binding }) => binding).join(","),
    );
    for (const instance of [a, b]) {
      expect(structuredClone(instance.health)).toMatchObject({
        status: expect.stringMatching(/^(healthy|warning|error)$/),
        issue_count: expect.any(Number),
        hygiene_count: expect.any(Number),
      });
      for (const field of ["hooks_trusted", "hooks_total", "top_issue", "runs_bytes"])
        expect(instance.health).toHaveProperty(field);
    }
    expect(a.active_tasks).toHaveLength(1);
    expect(structuredClone(a.active_tasks[0])).toMatchObject({
      task_id: shared.task_id,
      title: "Alpha API_TOKEN=***",
      status: "OPEN",
      endpoint: shared.endpoint,
      updated_at: alpha.ledger!.getTask(shared.task_id)!.updated_at,
      gap_count: expect.any(Number),
      open_blockers: 1,
      repos: expect.any(Array),
    });
    expect(a.active_tasks[0]).toHaveProperty("phase_summary");
    for (const node of ["spec", "phase", "review", "verify", "ship"])
      expect(a.active_tasks[0].nodes).toHaveProperty(node);
    expect(b.active_tasks[0].title).toBe("Beta task");
    const workspace = await converged<Workspace>(f, server, workspaceRoute, fresh);
    expect(workspace.health).toEqual(a.health);
    expect(workspace.archived_count).toBe(a.archived_count);
    expect(workspace.attention.length).toBe(a.attention_count);
    expect(workspace.active_tasks[0]).toMatchObject(a.active_tasks[0]);
    expect(workspace).toHaveProperty("instance");
    expect(workspace).toHaveProperty("blueprint");
    expect(workspace).not.toHaveProperty("archived_tasks");
    const blueprint = await converged<Fresh & Record<string, unknown>>(
      f,
      server,
      instancePath("alpha") + "/blueprint",
      fresh,
    );
    expect(blueprint).toMatchObject({
      hooks_trust: {
        checked: expect.any(Boolean),
        trustedCount: expect.any(Number),
        totalCount: expect.any(Number),
      },
      issues: expect.any(Array),
      verification_hygiene: expect.any(Array),
    });
    for (const ext of [
      "engineering",
      "security",
      "harnesses",
      "runs_cleanup",
      "runtime",
      "models",
      "commit_policy",
      "pr_template",
      "ship_policy",
    ])
      expect(blueprint.extensions).toHaveProperty(ext);
    const workflow = await converged<Fresh & Record<string, unknown>>(
      f,
      server,
      taskPath("alpha", shared.task_id) + "/workflow",
      fresh,
    );
    expect(workflow).toMatchObject({
      task: {
        task_id: shared.task_id,
        title: "Alpha API_TOKEN=***",
        status: "OPEN",
        endpoint: shared.endpoint,
      },
      task_repos: [],
      children: [],
      gaps: { blockers: [expect.objectContaining({ blocker_id: "fixture-blocker" })] },
    });
    for (const field of ["parent", "readiness", "spec", "phase", "review", "verify", "ship"])
      expect(workflow).toHaveProperty(field);
    for (const field of ["diff", "transcript", "events", "raw_events"])
      expect(workflow).not.toHaveProperty(field);
    expect((await f.exchange(server, workspaceRoute)).headers["x-forge-binding"]).toBe(a.binding);
    expect(JSON.stringify([home, workspace, blueprint, workflow])).not.toContain(secret);
    expect(JSON.stringify([workspace, blueprint, workflow])).not.toContain("Beta task");
  } finally {
    await f.close();
  }
}, 45000);

test("N04 archived filter and stable offset pagination preserve exactly the selected terminal tasks", async () => {
  const f = httpFixture();
  try {
    const w = f.workspace("alpha");
    const ledger = w.ledger!;
    openTask(ledger, "open-task", "Match title");
    const expected = new Map<string, { title: string; status: string }>();
    for (let i = 0; i < 103; i++) {
      const id = "terminal-" + String(i).padStart(3, "0");
      const title = i % 2 ? "Match title" : "Other title";
      openTask(ledger, id, title);
      const status = ["CLOSED", "CANCELLED", "ABANDONED"][i % 3];
      if (status === "CLOSED")
        ledger.closeTask({ task_id: id, archive: false, forceIncomplete: true, forceReason: "Fixture" });
      if (status === "CANCELLED") ledger.cancelTask({ task_id: id, reason: "Fixture" });
      if (status === "ABANDONED") ledger.abandonTask({ task_id: id, reason: "Fixture" });
      expected.set(id, { title, status });
    }
    ledger.db.query("UPDATE tasks SET updated_at='2026-01-01T00:00:00.000Z' WHERE status <> 'OPEN'").run();
    f.registry();
    const server = f.start();
    const path = instancePath("alpha") + "/archived";
    const page = (query = "") => converged<ArchivePage>(f, server, path + query, fresh);
    const collected: string[] = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const result = await page("?cursor=" + cursor);
      expect(result.total).toBe(expected.size);
      expect(result.archived_tasks).toHaveLength(Math.min(20, expected.size - cursor));
      for (const row of result.archived_tasks) {
        expect(expected.has(row.task_id)).toBe(true);
        expect(row).toMatchObject(expected.get(row.task_id)!);
        expect(row).toHaveProperty("closure");
        expect(row).toHaveProperty("evidence_summary");
        collected.push(row.task_id);
      }
      cursor = result.next_cursor;
      expect(cursor).toBe(collected.length < expected.size ? collected.length : null);
    }
    expect(new Set(collected)).toEqual(new Set(expected.keys()));
    expect(collected).toHaveLength(expected.size);
    const explicit = await page("?limit=20&cursor=0");
    const reordered = await page("?cursor=0&limit=20");
    expect(explicit).toEqual(reordered);
    expect(explicit.archived_tasks.map(({ task_id }) => task_id)).toEqual(collected.slice(0, 20));
    expect((await page("?limit=1")).archived_tasks.map(({ task_id }) => task_id)).toEqual(
      collected.slice(0, 1),
    );
    expect((await page("?limit=100")).archived_tasks.map(({ task_id }) => task_id)).toEqual(
      collected.slice(0, 100),
    );
    for (const status of ["CLOSED", "CANCELLED", "ABANDONED"]) {
      const ids = collected.filter(
        (id) => expected.get(id)!.status === status && expected.get(id)!.title === "Match title",
      );
      const filtered = await page("?limit=100&q=Match+title&status=" + status);
      expect(filtered.total).toBe(ids.length);
      expect(filtered.next_cursor).toBeNull();
      expect(filtered.archived_tasks.map(({ task_id }) => task_id)).toEqual(ids);
    }
    expect((await page("?q=terminal-007")).archived_tasks.map(({ task_id }) => task_id)).toEqual([
      "terminal-007",
    ]);
    for (const query of ["?cursor=103", "?cursor=999", "?q=missing"]) {
      expect(await page(query)).toMatchObject({ archived_tasks: [], next_cursor: null });
    }
  } finally {
    await f.close();
  }
}, 60000);

test("C04 five new HTTP resources reject malformed parameters, methods and authority", async () => {
  const f = httpFixture();
  try {
    const w = f.workspace("alpha");
    openTask(w.ledger!, "shared-task");
    f.registry();
    const server = f.start();
    const routes = [
      "/api/home",
      instancePath("alpha") + "/workspace",
      instancePath("alpha") + "/blueprint",
      instancePath("alpha") + "/archived",
      taskPath("alpha", "shared-task") + "/workflow",
    ];
    for (const route of routes) {
      for (const query of ["?unknown=CANARY_NOT_ECHOED", "?unknown=1&unknown=2", "?q=%GG"]) {
        const response = await f.exchange(server, route + query);
        expect(response.status).toBe(400);
        expect(response.body).not.toContain("CANARY_NOT_ECHOED");
      }
      for (const options of [
        { host: "foreign.invalid" },
        { origin: "" },
        { origin: "null" },
        { origin: "http://foreign.invalid" },
      ]) {
        expect((await f.exchange(server, route, options)).status).toBe(403);
      }
      for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
        const response = await f.exchange(server, route, { method });
        expect(response.status).toBe(405);
        expect(response.headers.allow).toBe("GET");
      }
      expect((await f.exchange(server, route + "/extra")).status).toBe(404);
    }
    for (const query of [
      "limit=0",
      "limit=101",
      "limit=1&limit=2",
      "cursor=-1",
      "cursor=1.5",
      "cursor=9007199254740992",
      "status=OPEN",
    ])
      expect((await f.exchange(server, instancePath("alpha") + "/archived?" + query)).status).toBe(400);
    for (const route of [
      "/api/instances/alpha%2Fbeta/workspace",
      "/api/instances/%GG/blueprint",
      taskPath("alpha", "a%2Fb") + "/workflow",
    ])
      expect((await f.exchange(server, route)).status).toBe(400);
    expect((await f.exchange(server, taskPath("alpha", "unknown") + "/workflow")).status).toBe(404);
  } finally {
    await f.close();
  }
}, 30000);
