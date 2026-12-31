import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Registry } from "../../../src/instance-registry/registry";
import { type Checks, type Fixture, type Lease, file, json, read, run, subscribe, until } from "./harness";

export async function registryStage(lease: Lease, f: Fixture, c: Checks) {
  const cli = join(lease.root, "release", "dist/cli.js");
  const defaultEnv: Record<string, string> = { ...f.env };
  delete defaultEnv.FORGE_UI_REGISTRY;
  const work = join(f.root, "temporary-init");
  mkdirSync(work);
  await c.case("R01/R02 built CLI", async () => {
    for (const action of ["init", "sync"]) {
      c.assert(
        "temporary CLI " + action,
        run([process.execPath, cli, action, work], f.root, defaultEnv).code === 0,
      );
      c.assert(
        "temporary default registry untouched " + action,
        !existsSync(join(f.env.XDG_CONFIG_HOME, "forge-kit")),
      );
    }
    c.assert(
      "explicit temporary register",
      run([process.execPath, cli, "ui", "register"], work, defaultEnv).code === 0,
    );
    const explicit = join(f.env.XDG_CONFIG_HOME, "forge-kit/ui-registry.json");
    const before = readFileSync(explicit);
    c.assert(
      "explicit registry retained",
      run([process.execPath, cli, "sync", work], f.root, defaultEnv).code === 0 &&
        before.equals(readFileSync(explicit)),
    );
  });
  await c.case("R01 normal non-temporary default registration", async () => {
    const ordinary = mkdtempSync(join(userInfo().homedir, ".forge-live-fixture-"));
    file(join(ordinary, "live-owner"), lease.token);
    json(join(f.root, "normal.json"), { path: ordinary, token: lease.token });
    try {
      const env = { ...defaultEnv, XDG_CONFIG_HOME: join(f.root, "normal-xdg") };
      c.assert(
        "ordinary init succeeds",
        run([process.execPath, cli, "init", ordinary], f.root, env).code === 0,
      );
      const registry = read<Registry>(join(env.XDG_CONFIG_HOME, "forge-kit/ui-registry.json"));
      c.assert(
        "ordinary root automatically registered",
        registry.instances.length === 1 && registry.instances[0].root === ordinary,
      );
    } finally {
      rmSync(ordinary, { recursive: true });
      rmSync(join(f.root, "normal.json"));
    }
  });
  f.workspace("home-target");
  f.workspace("prune-target");
  f.workspace("alpha");
  f.workspace("beta");
  f.register("missing");
  const dangling = f.register("dangling");
  symlinkSync(join(f.root, "absent"), dangling);
  const loop = f.register("loop");
  symlinkSync(loop, loop);
  file(f.register("ordinary"), "ordinary");
  f.register("not-directory", join(f.root, "ordinary", "child"));
  mkdirSync(f.register("missing-config"));
  const bad = f.workspace("bad-ledger");
  file(bad.dbPath, "fixture corrupt ledger");
  const restricted = f.workspace("restricted");
  chmodSync(restricted.dbPath, 0);
  try {
    c.observations.before = f.entries.map(({ id }) => id);
    await f.start();
    const ids = () => read<Registry>(f.registryPath).instances.map((entry) => entry.id);
    // Health reports the serving socket before asynchronous startup pruning
    // completes. Observe disk only, within the first periodic retry interval.
    const startup = performance.now();
    c.observations.atStartupHealth = ids();
    while (
      (ids().includes("missing") || ids().includes("not-directory")) &&
      performance.now() - startup < 750
    ) {
      await Bun.sleep(10);
    }
    c.observations.afterStartup = ids();
    c.observations.startupDiskWaitMs = performance.now() - startup;
    c.assert(
      "R03 startup prunes absence and ENOTDIR",
      !ids().includes("missing") && !ids().includes("not-directory"),
    );
    c.assert(
      "R04 uncertain roots retained",
      ["dangling", "loop", "ordinary", "missing-config", "bad-ledger", "restricted"].every((id) =>
        ids().includes(id),
      ),
    );
    const stream = await subscribe(f);
    try {
      await stream.next("connected");
      const before = read<Registry>(f.registryPath);
      const index = stream.frames.length;
      rmSync(join(f.root, "beta"), { recursive: true });
      const list = await f.exchange("/api/instances");
      c.assert(
        "R03 list removes physically deleted root",
        list.status === 200 &&
          Array.isArray(list.body.instances) &&
          !list.body.instances.some((row) => row.id === "beta"),
      );
      await stream.next("registry.updated", index);
      c.assert(
        "R03 SSE and disk service preserved",
        JSON.stringify(read<Registry>(f.registryPath).service) === JSON.stringify(before.service) &&
          !ids().includes("beta"),
      );
      c.assert(
        "R03 removed binding rejected",
        (await f.exchange("/api/instances/beta/workspace")).status === 404,
      );
      rmSync(join(f.root, "home-target"), { recursive: true });
      const homepage = await f.exchange("/api/home");
      c.assert(
        "R03 home prunes physically deleted root",
        homepage.status === 200 &&
          Array.isArray(homepage.body.instances) &&
          !homepage.body.instances.some((row) => row.id === "home-target"),
      );
      c.observations.afterHome = ids();
      rmSync(join(f.root, "prune-target"), { recursive: true });
      c.assert(
        "R03 built CLI prune",
        run([process.execPath, cli, "ui", "prune"], f.root, f.env).code === 0 &&
          !ids().includes("prune-target"),
      );
      c.observations.afterCliPrune = ids();
      const data = read<Registry>(f.registryPath);
      data.instances.push({
        id: "gone",
        name: "gone",
        root: join(f.root, "gone"),
        registered_at: "2026-01-01T00:00:00Z",
        last_seen_at: "2026-01-01T00:00:00Z",
      });
      const update = stream.frames.length;
      file(f.registryPath, JSON.stringify(data));
      await stream.next("registry.updated", update);
      await until(
        async () => ids(),
        (value) => !value.includes("gone"),
      );
      c.assert("R03 listener removes new missing root", !ids().includes("gone"));
      c.observations.afterListener = ids();
    } finally {
      await stream.close();
    }
  } finally {
    chmodSync(restricted.dbPath, 0o600);
    await f.stop();
  }
  c.incomplete.push(
    "R01 platform alias matrix; R05 lock races and preview isolation require independent contract evidence",
  );
}
