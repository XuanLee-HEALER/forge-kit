import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Registry } from "../../src/instance-registry/registry";
import { httpFixture, instancePath, openTask, writeFixtureFile } from "./http-fixture";
import { subscribe } from "./sse-fixture";

test("R03/R04 startup prunes physical absence but preserves uncertainty and live registrations", async () => {
  const f = httpFixture();
  try {
    const live = f.workspace("alpha");
    openTask(live.ledger!, "alpha-task");
    const deleted = f.workspace("deleted", { offline: true });
    const dangling = f.workspace("dangling", { offline: true });
    symlinkSync(join(f.root, "missing-target"), dangling.path);
    const loop = f.workspace("loop", { offline: true });
    symlinkSync(loop.path, loop.path);
    const ordinary = f.workspace("ordinary", { offline: true });
    writeFileSync(ordinary.path, "fixture file");
    f.workspace("nested", { offline: true });
    f.entries.find(({ id }) => id === "nested")!.root = join(ordinary.path, "missing-child");
    f.workspace("ancestor", { offline: true });
    const alias = join(f.root, "ancestor-alias");
    symlinkSync(join(f.root, "missing-parent"), alias);
    f.entries.find(({ id }) => id === "ancestor")!.root = join(alias, "workspace");
    const broken = f.workspace("broken", { missing: true });
    writeFixtureFile(broken.dbPath, "fixture corrupt database");
    const unconfigured = f.workspace("unconfigured", { offline: true });
    mkdirSync(unconfigured.path);
    f.registry();
    const before: Registry = JSON.parse(readFileSync(f.registryPath, "utf8"));
    const server = f.start();
    const list = await f.json<{ instances: { id: string }[] }>(server, "/api/instances");
    const survivors = before.instances.filter(({ id }) => id !== "deleted" && id !== "nested");
    expect(list.instances.map(({ id }) => id)).toEqual(survivors.map(({ id }) => id));
    expect(JSON.parse(readFileSync(f.registryPath, "utf8"))).toEqual({
      ...before,
      instances: survivors,
    });
    expect(existsSync(deleted.path)).toBe(false);
    expect(readFileSync(ordinary.path, "utf8")).toBe("fixture file");
    expect(readFileSync(broken.dbPath, "utf8")).toBe("fixture corrupt database");
    expect((await f.exchange(server, instancePath("deleted") + "/overview")).status).toBe(404);
  } finally {
    await f.close();
  }
});

test("R03 online deletion revokes binding, persists only the removed entry and notifies SSE", async () => {
  const f = httpFixture();
  const a = f.workspace("alpha");
  const b = f.workspace("beta");
  openTask(a.ledger!, "shared-task", "Alpha");
  openTask(b.ledger!, "shared-task", "Beta");
  f.registry();
  const before: Registry = JSON.parse(readFileSync(f.registryPath, "utf8"));
  const server = f.start();
  const global = await subscribe(server, null);
  const scoped = await subscribe(server, "alpha");
  try {
    const initial = await f.exchange(server, instancePath("alpha") + "/overview");
    expect(initial.status).toBe(200);
    expect(initial.headers["x-forge-binding"]).toBeTruthy();
    rmSync(a.path, { recursive: true });
    const list = await f.json<{ instances: { id: string }[] }>(server, "/api/home");
    expect(list.instances.map(({ id }) => id)).toEqual(["beta"]);
    await Promise.all([global.next("registry.updated"), scoped.next("registry.updated")]);
    expect(JSON.parse(readFileSync(f.registryPath, "utf8"))).toEqual({
      ...before,
      instances: [before.instances[1]],
    });
    expect((await f.exchange(server, instancePath("alpha") + "/overview")).status).toBe(404);
    expect((await f.exchange(server, instancePath("beta") + "/overview")).status).toBe(200);
  } finally {
    await Promise.all([global.close(), scoped.close()]);
    await f.close();
  }
});

test("R05 preview never cleans registered missing roots and bad registry bytes are not overwritten", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    openTask(a.ledger!, "alpha-task");
    f.workspace("gone", { offline: true });
    f.registry();
    const before = readFileSync(f.registryPath);
    const preview = f.start({ previewRoot: a.path });
    const instances = await f.json<{ instances: { id: string }[] }>(preview, "/api/instances");
    expect(instances.instances.map(({ id }) => id)).toEqual(["alpha"]);
    const home = await f.json<{ instances: { id: string }[] }>(preview, "/api/home");
    expect(home.instances.map(({ id }) => id)).toEqual(["alpha"]);
    expect(readFileSync(f.registryPath)).toEqual(before);
    const invalid = Buffer.from('{"invalid"');
    writeFileSync(f.registryPath, invalid);
    const server = f.start();
    for (const route of ["/api/instances", "/api/home"]) {
      const result = await f.exchange(server, route);
      expect(result.status).toBe(503);
      expect(readFileSync(f.registryPath)).toEqual(invalid);
    }
    f.registry();
    const recovered = await f.json<{ instances: { id: string }[] }>(server, "/api/instances");
    expect(recovered.instances.map(({ id }) => id)).toEqual(["alpha"]);
  } finally {
    await f.close();
  }
});
