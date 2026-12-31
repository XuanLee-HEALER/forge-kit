import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Registry } from "../../src/instance-registry/registry";
import { InstanceBindings, type BoundInstance } from "../../src/ui/http/instance-binding";
import { ReadModel } from "../../src/ui/read-model/model";
import * as sse from "../../src/ui/realtime/sse";
import { adminFixture } from "./admin-fixture";
import { httpFixture, instancePath, openTask } from "./http-fixture";
import { join } from "node:path";
import { subscribe } from "./sse-fixture";

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 8000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("Timed out waiting for registry evidence");
    await Bun.sleep(15);
  }
}

function registryProbe() {
  const calls: string[] = [];
  const bindings: (string[] | null)[] = [];
  const originalRegistry = ReadModel.prototype.registry;
  const registry = spyOn(ReadModel.prototype, "registry").mockImplementation(function (
    this: ReadModel,
    path,
  ) {
    calls.push(new Error().stack ?? "");
    return originalRegistry.call(this, path);
  });
  const originalHub = sse.createSseHub;
  const hub = spyOn(sse, "createSseHub").mockImplementation((...args) => {
    const actual = originalHub(...args);
    const update = actual.updateBindings;
    actual.updateBindings = (registered) => {
      bindings.push(registered?.map(({ instance }) => instance.id) ?? null);
      update(registered);
    };
    return actual;
  });
  // Keep the actual timers and cancellation semantics, but move competing sources
  // past this probe's deadline. Registry's filesystem watcher is left untouched.
  const originalInterval = globalThis.setInterval;
  const interval = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: Parameters<typeof setInterval>[0],
    delay?: number,
    ...args: unknown[]
  ) => {
    const stack = new Error().stack ?? "";
    return originalInterval(callback, stack.includes("/http/server.ts") ? 60_000 : delay, ...args);
  }) as typeof setInterval);
  const originalTimeout = globalThis.setTimeout;
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: Parameters<typeof setTimeout>[0],
    delay?: number,
    ...args: unknown[]
  ) => {
    const stack = new Error().stack ?? "";
    return originalTimeout(callback, stack.includes("/realtime/ledger-watcher.ts") ? 60_000 : delay, ...args);
  }) as typeof setTimeout);
  return {
    calls,
    bindings,
    close() {
      timeout.mockRestore();
      interval.mockRestore();
      hub.mockRestore();
      registry.mockRestore();
    },
  };
}

test("R03 startup actually invokes registry cleanup and publishes the pruned bindings with no SSE clients", async () => {
  const f = httpFixture();
  const probe = registryProbe();
  try {
    f.workspace("alpha");
    f.workspace("gone", { offline: true });
    f.registry();
    const before: Registry = JSON.parse(readFileSync(f.registryPath, "utf8"));
    const server = f.start();
    await until(() => probe.bindings.some((ids) => ids?.join(",") === "alpha"));
    expect(probe.calls).toHaveLength(1);
    expect(probe.calls[0]).toContain("startUiServer");
    expect(probe.bindings).toEqual([["alpha", "gone"], ["alpha"]]);
    expect(JSON.parse(readFileSync(f.registryPath, "utf8"))).toEqual({
      ...before,
      instances: [before.instances[0]],
    });
    expect(await f.json(server, "/api/health")).toMatchObject({ active_sse_clients: 0, instance_count: 1 });
    const list = await f.json<{ instances: { id: string }[] }>(server, "/api/instances");
    const home = await f.json<{ instances: { id: string }[] }>(server, "/api/home");
    expect(list.instances.map(({ id }) => id)).toEqual(["alpha"]);
    expect(home.instances.map(({ id }) => id)).toEqual(["alpha"]);
  } finally {
    await f.close();
    probe.close();
  }
});

for (const entry of ["instances", "home", "listener"] as const) {
  test(`R03 ${entry} independently prunes a deleted registered root and revokes its live SSE binding`, async () => {
    const f = httpFixture();
    const probe = registryProbe();
    const get = InstanceBindings.prototype.get;
    let held: BoundInstance | undefined;
    let owner: InstanceBindings | undefined;
    const capture = spyOn(InstanceBindings.prototype, "get").mockImplementation(function (
      this: InstanceBindings,
      id,
    ) {
      const bound = get.call(this, id);
      if (id === "alpha" && !held) {
        held = bound;
        owner = this;
      }
      return bound;
    });
    let global: Awaited<ReturnType<typeof subscribe>> | undefined;
    let scoped: Awaited<ReturnType<typeof subscribe>> | undefined;
    try {
      const alpha = f.workspace("alpha");
      const beta = f.workspace("beta");
      openTask(alpha.ledger!, "shared-task", "Alpha");
      openTask(beta.ledger!, "shared-task", "Beta");
      f.registry();
      const before: Registry = JSON.parse(readFileSync(f.registryPath, "utf8"));
      const server = f.start();
      await until(() => probe.calls.length > 0 && probe.bindings.length >= 2);
      const initial = await f.exchange(server, instancePath("alpha") + "/overview");
      expect(initial.status).toBe(200);
      expect(initial.headers["x-forge-binding"]).toBe(held!.binding);
      global = await subscribe(server, null);
      scoped = await subscribe(server, "alpha");
      await Promise.all([global.next("snapshot.required"), scoped.next("snapshot.required")]);
      await scoped.next("instance.health", ({ available }) => available === true);
      const index = probe.calls.length;
      rmSync(alpha.path, { recursive: true });
      if (entry === "listener") {
        // Refresh the deleted entry itself, so the watcher observes a real
        // registry content change even though pruning must retain Beta verbatim.
        f.entries[0].last_seen_at = "2026-01-02T00:00:00.000Z";
        writeFileSync(f.registryPath, JSON.stringify({ ...before, instances: f.entries }));
      } else {
        const result = await f.json<{ instances: { id: string }[] }>(server, "/api/" + entry);
        expect(result.instances.map(({ id }) => id)).toEqual(["beta"]);
      }
      await Promise.all([global.next("registry.updated"), scoped.next("registry.updated")]);
      await until(() => probe.calls.length > index);
      expect(probe.calls[index]).toContain(entry === "listener" ? "/realtime/sse.ts" : "handle");
      expect(JSON.parse(readFileSync(f.registryPath, "utf8"))).toEqual({
        ...before,
        instances: [before.instances[1]],
      });
      expect(() => owner!.verify(held!)).toThrow();
      await Promise.race([
        scoped.ended,
        Bun.sleep(3000).then(() => {
          if (!scoped) return;
          throw new Error("Revoked SSE stream did not close");
        }),
      ]);
      expect(await f.json(server, "/api/health")).toMatchObject({ active_sse_clients: 1 });
      for (const route of ["/api/instances", "/api/home"]) {
        const list = await f.json<{ instances: { id: string }[] }>(server, route);
        expect(list.instances.map(({ id }) => id)).toEqual(["beta"]);
      }
      expect((await f.exchange(server, instancePath("alpha") + "/overview")).status).toBe(404);
      expect((await f.exchange(server, instancePath("beta") + "/overview")).status).toBe(200);
    } finally {
      await Promise.all([global?.close(), scoped?.close()]);
      await f.close();
      capture.mockRestore();
      probe.close();
    }
  }, 20_000);
}

test("R01 installed no-argument sync from unrelated temporary cwd automatically registers its ordinary workbench", () => {
  const f = adminFixture();
  try {
    const { FORGE_UI_REGISTRY: _registry, ...env } = f.env;
    f.ok(["init", f.work, "--no-ui-register"], { env });
    const registry = join(f.xdg, "forge-kit/ui-registry.json");
    expect(existsSync(registry)).toBe(false);
    f.ok(["sync"], { env, cwd: f.root, entry: join(f.work, ".workbench/bin/cli.js") });
    expect(f.read(registry).instances.map(({ root }) => root)).toEqual([f.work]);
  } finally {
    f.cleanup();
  }
}, 45_000);
