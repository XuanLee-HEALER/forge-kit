import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { httpFixture, instancePath, openTask } from "./http-fixture";
import { externalWriter, subscribe } from "./sse-fixture";

type Snapshot = {
  active_tasks: { task_id: string }[];
  freshness: { stale: boolean; refreshing: boolean; refreshed_at: string | null };
};

test("C03 real SSE annotation heartbeats arrive independently of ledger notifications", async () => {
  const f = httpFixture();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    f.registry();
    const server = f.start();
    const response = await fetch("http://127.0.0.1:" + server.port + "/api/events", {
      signal: controller.signal,
      proxy: "",
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const comments: string[] = [];
    let remainder = "";
    try {
      while (comments.length < 4) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        remainder += decoder.decode(chunk.value, { stream: true });
        for (;;) {
          const delimiter = remainder.indexOf("\n\n");
          if (delimiter < 0) break;
          const frame = remainder.slice(0, delimiter);
          remainder = remainder.slice(delimiter + 2);
          if (frame.startsWith(":")) comments.push(frame);
        }
      }
      expect(comments[0]).toBe(": connected");
      expect(comments.slice(1).every((frame) => frame.startsWith(":") && frame !== ": connected")).toBe(true);
    } finally {
      await reader.cancel();
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    await f.close();
  }
}, 10000);

test("A02/C03 independent commits converge and completed publication refreshes SSE clients", async () => {
  const f = httpFixture();
  const w = f.workspace("alpha");
  openTask(w.ledger!, "first-task");
  f.registry();
  const server = f.start();
  const stream = await subscribe(server, "alpha");
  const global = await subscribe(server, null);
  const path = instancePath("alpha") + "/workspace";
  const settled = async (count: number) => {
    const deadline = performance.now() + 12000;
    do {
      const snapshot = await f.json<Snapshot>(server, path);
      if (
        !snapshot.freshness.stale &&
        !snapshot.freshness.refreshing &&
        snapshot.freshness.refreshed_at !== null &&
        snapshot.active_tasks.length === count
      )
        return snapshot;
      await Bun.sleep(25);
    } while (performance.now() < deadline);
    throw new Error("Timed out waiting for fresh workspace");
  };
  try {
    const initial = await settled(1);
    const frameOffset = stream.frames.length;
    const globalOffset = global.frames.length;
    externalWriter(
      f,
      w.path,
      "ledger.openTask({task_id:'second-task',title:'Second fixture',endpoint:'local',depth:'targeted'});",
    );
    const reads = await Promise.all(Array.from({ length: 12 }, () => f.json<Snapshot>(server, path)));
    for (const snapshot of reads) {
      if (snapshot.active_tasks.length === 1) {
        expect(snapshot.freshness.stale).toBe(true);
        expect(snapshot.freshness.refreshed_at).toBe(initial.freshness.refreshed_at);
      }
      expect([1, 2]).toContain(snapshot.active_tasks.length);
    }
    const current = await settled(2);
    expect(current.active_tasks.map(({ task_id }) => task_id).sort()).toEqual(["first-task", "second-task"]);
    expect(Date.parse(current.freshness.refreshed_at!)).toBeGreaterThan(
      Date.parse(initial.freshness.refreshed_at!),
    );
    const deadline = performance.now() + 8000;
    while (
      !stream.frames
        .slice(frameOffset)
        .some(({ event }) => ["readmodel.updated", "snapshot.required"].includes(event))
    ) {
      if (performance.now() >= deadline) throw new Error("Missing read-model completion SSE");
      await Bun.sleep(25);
    }
    while (
      !global.frames
        .slice(globalOffset)
        .some(
          ({ event, data }) =>
            event === "readmodel.updated" && data.instance_id === "alpha" && data.resource === "workspace",
        )
    ) {
      if (performance.now() >= deadline) throw new Error("Missing global workspace completion SSE");
      await Bun.sleep(25);
    }
    for (let i = 0; i < 3; i++) expect(await f.json<Snapshot>(server, path)).toEqual(current);
  } finally {
    await global.close();
    await stream.close();
    await f.close();
  }
}, 30000);

test("T08 warm same-binding schema incompatibility withdraws cached tasks and recovers on global SSE", async () => {
  const f = httpFixture();
  try {
    const alpha = f.workspace("alpha");
    const beta = f.workspace("beta");
    openTask(alpha.ledger!, "alpha-task");
    openTask(beta.ledger!, "beta-task");
    f.registry();
    const server = f.start();
    const stream = await subscribe(server, null);
    const route = instancePath("alpha") + "/workspace";
    type HomeRow = Omit<Snapshot, "active_tasks"> & {
      id: string;
      binding: string;
      online: boolean | null;
      unavailable_reason: string | null;
      active_task_count: number | null;
      active_tasks: Snapshot["active_tasks"] | null;
    };
    const home = () => f.json<{ instances: HomeRow[] }>(server, "/api/home");
    const fresh = async () => {
      const deadline = performance.now() + 12000;
      do {
        const value = await home();
        if (
          value.instances.every(
            (row) => !row.freshness.stale && !row.freshness.refreshing && row.active_tasks?.length === 1,
          )
        )
          return value.instances;
        await Bun.sleep(25);
      } while (performance.now() < deadline);
      throw new Error("Timed out waiting for fresh home");
    };
    function schemaMarker(version?: number) {
      const db = new Database(alpha.dbPath);
      try {
        if (version !== undefined) db.run(`PRAGMA user_version=${version}`);
        return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
      } finally {
        db.close();
      }
    }
    const schema = schemaMarker();
    try {
      const [beforeAlpha, beforeBeta] = await fresh();
      expect((await f.json<Snapshot>(server, route)).active_tasks.map((task) => task.task_id)).toEqual([
        "alpha-task",
      ]);
      await stream.next("instance.health", (data) => data.instance_id === "alpha" && data.available === true);
      expect(schemaMarker(0)).toBe(0);
      const unavailable = await stream.next(
        "instance.health",
        (data) => data.instance_id === "alpha" && data.available === false,
      );
      expect(unavailable.data.reason).toBe("ledger_incompatible");
      const [failedAlpha, stableBeta] = (await home()).instances;
      expect(failedAlpha.binding).toBe(beforeAlpha.binding);
      expect(failedAlpha.unavailable_reason).toBeTruthy();
      expect(failedAlpha.active_tasks).toBeNull();
      expect(failedAlpha.active_task_count).toBeNull();
      expect(stableBeta.binding).toBe(beforeBeta.binding);
      expect(stableBeta.active_tasks?.map((task) => task.task_id)).toEqual(["beta-task"]);
      const failure = await f.json<{ error: { code: string } }>(server, route, 503);
      expect(failure.error.code).toBe("ledger_incompatible");
      expect(schemaMarker(schema)).toBe(schema);
      await stream.next("instance.health", (data) => data.instance_id === "alpha" && data.available === true);
      const [restoredAlpha, restoredBeta] = await fresh();
      expect(restoredAlpha.binding).toBe(beforeAlpha.binding);
      expect(restoredAlpha.unavailable_reason).toBeNull();
      expect(restoredAlpha.active_tasks?.map((task) => task.task_id)).toEqual(["alpha-task"]);
      expect(restoredBeta.binding).toBe(beforeBeta.binding);
      expect(restoredBeta.active_tasks?.map((task) => task.task_id)).toEqual(["beta-task"]);
      expect((await f.json<Snapshot>(server, route)).active_tasks.map((task) => task.task_id)).toEqual([
        "alpha-task",
      ]);
    } finally {
      expect(schemaMarker(schema)).toBe(schema);
      await stream.close();
    }
  } finally {
    await f.close();
  }
}, 45000);
