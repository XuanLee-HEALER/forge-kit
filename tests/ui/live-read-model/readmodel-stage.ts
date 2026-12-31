import { readFileSync, rmSync, renameSync } from "node:fs";
import {
  type Checks,
  type Fixture,
  type Json,
  armed,
  file,
  fresh,
  freshness,
  paths,
  ready,
  subscribe,
  until,
} from "./harness";

export function fields(value: Json, names: readonly string[]) {
  return names.every((name) => Object.hasOwn(value, name));
}
export function rows(value: Json, key: string): Json[] {
  const result = value[key];
  if (!Array.isArray(result)) throw new Error("expected array");
  return result;
}

export async function readmodelStage(f: Fixture, c: Checks) {
  const alpha = f.workspace("alpha", 102);
  f.attach(alpha.path);
  f.workspace("beta");
  await f.start();
  const stream = await subscribe(f, "?instance=alpha");
  try {
    await stream.next("connected");
    for (const path of paths) {
      const first = await f.exchange(path);
      c.assert("A01 cold HTTP " + path, first.status === 200 || first.status === 503);
      const result = await ready(f, path);
      c.assert("A01 fresh and bound " + path, fresh(result) && Boolean(result.binding));
    }
    const home = await ready(f, paths[0]);
    const alphaRow = rows(home.body, "instances").find((value) => value.id === "alpha")!;
    c.assert(
      "N01 home fields",
      fields(alphaRow, [
        "id",
        "name",
        "root",
        "binding",
        "online",
        "kit_version",
        "unavailable_reason",
        "health",
        "active_tasks",
        "archived_count",
        "attention_count",
        "freshness",
      ]),
    );
    c.assert(
      "N01 active fields",
      fields(rows(alphaRow, "active_tasks")[0], [
        "task_id",
        "title",
        "status",
        "endpoint",
        "updated_at",
        "gap_count",
        "open_blockers",
        "repos",
        "phase_summary",
        "nodes",
      ]),
    );
    const workspace = (await ready(f, paths[1])).body;
    c.assert(
      "N02 workspace and archive count",
      fields(workspace, [
        "instance",
        "health",
        "blueprint",
        "attention",
        "active_tasks",
        "archived_count",
        "freshness",
      ]) &&
        workspace.archived_count === 102 &&
        !("archived_tasks" in workspace),
    );
    const blueprint = (await ready(f, paths[2])).body;
    c.assert(
      "N03 diagnostics fields",
      fields(blueprint, [
        "repositories",
        "extensions",
        "hooks_trust",
        "issues",
        "verification_hygiene",
        "runs",
      ]),
    );
    const ids = new Set<unknown>();
    let cursor = 0;
    for (;;) {
      const page = (await ready(f, paths[3] + "?limit=20&cursor=" + cursor)).body;
      c.assert("N04 total and page size", page.total === 102 && rows(page, "archived_tasks").length <= 20);
      for (const row of rows(page, "archived_tasks")) {
        c.assert(
          "N04 unique archive",
          !ids.has(row.task_id) && fields(row, ["closure", "evidence_summary", "parent_task_id"]),
        );
        ids.add(row.task_id);
      }
      if (page.next_cursor === null) break;
      c.assert("N04 cursor progress", Number(page.next_cursor) > cursor);
      cursor = Number(page.next_cursor);
    }
    c.assert("N04 complete pagination", ids.size === 102);
    const filtered = (await ready(f, paths[3] + "?q=Duplicate&status=CANCELLED&limit=100")).body;
    c.assert(
      "N04 filter before pagination",
      filtered.total === 34 && rows(filtered, "archived_tasks").every((row) => row.status === "CANCELLED"),
    );
    const normalized = await ready(f, paths[3] + "?cursor=0&limit=20");
    c.assert(
      "A01 normalized keys",
      freshness(normalized)?.refreshed_at === freshness(await ready(f, paths[3]))?.refreshed_at,
    );
    const workflow = (await ready(f, paths[4])).body;
    c.assert(
      "N05 workflow fields",
      fields(workflow, ["task", "spec", "phase", "review", "verify", "ship", "gaps", "freshness"]),
    );
    const beta = (await ready(f, "/api/instances/beta/workspace")).body;
    c.assert(
      "A04 distinct same-id task",
      rows(workspace, "active_tasks")[0].title !== rows(beta, "active_tasks")[0].title,
    );
    const before = await ready(f, paths[4]);
    file(f.gate, "");
    c.assert("A02 writer commits", f.writer(alpha.path, "writer-task").code === 0);
    await until(
      () => f.exchange(paths[4]),
      (result) => freshness(result)?.refreshing,
    );
    await until(async () => armed(f), Boolean);
    const concurrent = await Promise.all(Array.from({ length: 12 }, () => f.exchange(paths[4])));
    c.assert(
      "A02 stale during materialization",
      concurrent.every(
        (result) =>
          freshness(result)?.stale &&
          freshness(result)?.refreshing &&
          freshness(result)?.refreshed_at === freshness(before)?.refreshed_at,
      ),
    );
    const starts = readFileSync(f.entered, "utf8").trim().split("\n");
    c.assert("A02 one heavy owner while blocked", new Set(starts).size === 1);
    const notification = stream.frames.length;
    rmSync(f.gate);
    file(f.released, "");
    await until(
      async () => stream.frames.slice(notification),
      (frames) => frames.some((frame) => ["readmodel.updated", "snapshot.required"].includes(frame.event)),
    );
    c.assert("A02 refresh completes", fresh(await ready(f, paths[4])));
    c.assert(
      "A02 writer value visible",
      rows((await ready(f, paths[1])).body, "active_tasks").some((row) => row.task_id === "writer-task"),
    );
    // Induce genuine worker failure at the controlled Git boundary, verify the
    // retained old snapshot, then release the wrapper and retry.
    const old = await ready(f, paths[4]);
    rmSync(f.entered + ".owners", { force: true });
    rmSync(f.entered, { force: true });
    rmSync(f.released, { force: true });
    file(f.gate, "");
    c.assert("A03 trigger independent write", f.writer(alpha.path, "failure-trigger").code === 0);
    c.observations.failureInjectionStep = "await refreshing";
    await until(
      () => f.exchange(paths[4]),
      (result) => freshness(result)?.refreshing,
    );
    c.observations.failureInjectionStep = "await private marker";
    await until(async () => armed(f), Boolean);
    c.observations.failureInjectionStep = "inject worker failure";
    f.failRefresh(c);
    c.observations.failureInjectionStep = "await stale failed snapshot";
    const failed = await until(
      () => f.exchange(paths[4]),
      (result) => freshness(result)?.stale && !freshness(result)?.refreshing,
    );
    c.observations.failureInjectionStep = "check stale failed snapshot";
    c.assert(
      "A03 failed refresh retains timestamp",
      freshness(failed)?.refreshed_at === freshness(old)?.refreshed_at,
    );
    c.observations.failureInjectionStep = "check beta";
    c.assert("A03 beta remains available", fresh(await ready(f, "/api/instances/beta/workspace")));
    rmSync(f.gate, { force: true });
    file(f.released, "");
    c.observations.failureInjectionStep = "await retry";
    c.assert("A03 refresh retry converges", fresh(await ready(f, paths[4])));
    c.observations.failureInjectionStep = "completed";

    // Replace the physical root while an old generation is still materializing.
    const oldBinding = (await ready(f, paths[1])).binding;
    rmSync(f.entered, { force: true });
    rmSync(f.released, { force: true });
    file(f.gate, "");
    c.assert("A04 trigger independent write", f.writer(alpha.path, "replacement-trigger").code === 0);
    await until(
      () => f.exchange(paths[4]),
      (result) => freshness(result)?.refreshing,
    );
    await until(async () => armed(f), Boolean);
    renameSync(alpha.path, alpha.path + "-replaced");
    const replaced = f.workspace("alpha", 0, false);
    c.assert("A04 new physical root writer", f.writer(replaced.path, "new-root-task").code === 0);
    f.registry();
    rmSync(f.gate, { force: true });
    file(f.released, "");
    const successor = await ready(f, paths[1]);
    c.assert(
      "A04 new binding and old data revoked",
      successor.binding !== oldBinding &&
        rows(successor.body, "active_tasks").some((row) => row.task_id === "new-root-task") &&
        !rows(successor.body, "active_tasks").some((row) => row.task_id === "shared-task"),
    );
    c.assert("A04 late old result rejected", (await f.exchange(paths[4])).status === 404);
  } finally {
    file(f.released, "");
    await stream.close();
    await f.stop();
  }
  c.incomplete.push(
    "A04 database-only replacement; A05 immutable WAL and transaction boundaries; A06/A07 internal counts; N03 doctor parity; N05/N06 full history require additional evidence",
  );
}
