import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { adminFixture, sourceEntry, timestamp } from "./admin-fixture";

test("C01 stable canonical identities, service settings, collisions and browser handoff", () => {
  const f = adminFixture();
  try {
    const a = f.workspace("a", "Demo Workbench");
    const b = f.workspace("b", "Demo Workbench");
    const alias = join(f.root, "alias");
    symlinkSync(a, alias);
    const register = (root: string) => f.ok(["ui", "register", root]);
    register(a);
    register(b);
    const [first, second] = f.read().instances;
    expect(first).toMatchObject({ root: a, id: "demo-workbench" });
    const suffix = (root: string) => createHash("sha256").update(root).digest("hex").slice(0, 4);
    expect(second).toMatchObject({ root: b, id: `demo-workbench-${suffix(b)}` });
    const snapshot = f.read();
    snapshot.instances[0].registered_at = timestamp;
    snapshot.instances[0].last_seen_at = timestamp;
    const service = {
      ...snapshot.service,
      kit_root: join(f.root, "service-kit"),
      kit_version: "1.0.2",
      port: 5418,
    };
    snapshot.service = service;
    f.write(snapshot);
    for (const [root, version] of [
      [a, "0.9.0"],
      [b, "0.10.1"],
    ])
      writeFileSync(join(root, ".workbench/kit-lock.json"), JSON.stringify({ kit_version: version }));
    f.workspace("a", "Renamed");
    register(alias);
    register(b);
    expect(f.read().instances).toHaveLength(2);
    expect(f.read().instances[0]).toMatchObject({
      id: first.id,
      root: a,
      name: "Renamed",
      registered_at: timestamp,
    });
    expect(Date.parse(f.read().instances[0].last_seen_at)).toBeGreaterThan(Date.parse(timestamp));
    expect(f.read().service).toEqual(service);

    const c = f.workspace("c", "Demo Workbench");
    const conflicting = f.read();
    conflicting.instances[1].id = `demo-workbench-${suffix(c)}`;
    f.write(conflicting);
    const before = readFileSync(f.registry, "utf8");
    const refused = f.run(["ui", "register", c]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/unique|唯一/i);
    expect(readFileSync(f.registry, "utf8")).toBe(before);

    const d = f.workspace("d", "Open Fixture");
    const skipped = f.run(["ui", "open", d, "--no-ui-register"]);
    expect(skipped.code).not.toBe(0);
    expect(skipped.err).toMatch(/register/i);
    expect(f.calls()).toEqual([]);
    expect(readFileSync(f.registry, "utf8")).toBe(before);
    f.ok(["ui", "open", d]);
    const listed = JSON.parse(f.ok(["ui", "list", "--json"]));
    const opened = listed.instances.find((entry: { root: string }) => entry.root === d);
    expect(opened).toMatchObject({ id: "open-fixture", root: d });
    expect(f.calls()).toEqual([["open", `http://forge.localhost:5418/w/${opened.id}`]]);
    f.ok(["ui", "open", alias, "--no-ui-register"]);
    expect(f.calls().at(-1)).toEqual(["open", `http://forge.localhost:5418/w/${first.id}`]);
    expect(f.calls().every(([command]) => command === "open")).toBe(true);
  } finally {
    f.cleanup();
  }
}, 20_000);

test("C02 init and sync preserve installation results and registry bytes on registration refusal", () => {
  const f = adminFixture();
  try {
    const commands = [
      ["init", f.work],
      ["init", f.work],
      ["sync", f.work],
    ];
    for (const args of commands) {
      const result = JSON.parse(f.ok(args));
      expect(realpathSync(result.root)).toBe(realpathSync(f.work));
      expect(result.lock.kit_version).toBe(currentVersion);
      expect(f.read().instances).toEqual([expect.objectContaining({ root: realpathSync(f.work) })]);
      rmSync(f.registry);
    }
    const blocked = join(f.root, "failed-init");
    mkdirSync(blocked);
    writeFileSync(join(blocked, "AGENTS.md"), "unmanaged");
    expect(f.run(["init", blocked]).code).not.toBe(0);
    expect(existsSync(f.registry)).toBe(false);
    f.ok(["ui", "register", f.work]);
    const good = readFileSync(f.registry, "utf8");
    const lock = f.registry + ".lock.sqlite";
    const token = "ghp_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (const mode of ["bad-json", "future-schema", "write-failure"]) {
      const raw =
        mode === "bad-json"
          ? `{"secret":"${token}"`
          : mode === "future-schema"
            ? JSON.stringify({ ...JSON.parse(good), schema_version: 999, token })
            : good;
      writeFileSync(f.registry, raw);
      if (mode === "write-failure") {
        rmSync(lock, { force: true });
        mkdirSync(lock);
      }
      const denied = f.run(["ui", "register", f.work]);
      expect(denied.code).not.toBe(0);
      expect(denied.err).toMatch(/registry/i);
      expect(denied.err).not.toContain(token);
      expect(readFileSync(f.registry, "utf8")).toBe(raw);
      for (const args of commands) {
        const baseline = JSON.parse(f.ok([...args, "--no-ui-register"]));
        const outcome = f.run(args);
        expect(outcome.code, outcome.err).toBe(0);
        expect(outcome.err).toMatch(/registry|registration/i);
        expect(outcome.err).not.toContain(token);
        const value = JSON.parse(outcome.out);
        expect({ ...value, lock: { ...value.lock, updated_at: baseline.lock.updated_at } }).toEqual(baseline);
        expect(readFileSync(f.registry, "utf8")).toBe(raw);
      }
    }
    expect(f.calls()).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("C02 automatic registration honors path precedence, opt-outs and test runtime", () => {
  const f = adminFixture();
  try {
    const xdg = join(f.xdg, "forge-kit/ui-registry.json");
    const home = join(f.home, ".config/forge-kit/ui-registry.json");
    const { FORGE_UI_REGISTRY: _registry, ...withXdg } = f.env;
    const { XDG_CONFIG_HOME: _xdg, ...withHome } = withXdg;
    f.ok(["init", f.work], { env: withHome });
    expect(f.read(home).instances).toHaveLength(1);
    expect(existsSync(xdg)).toBe(false);
    f.ok(["sync", f.work], { env: withXdg });
    expect(f.read(xdg).instances).toHaveLength(1);
    rmSync(home);
    rmSync(xdg);
    f.ok(["sync", f.work], { env: f.env });
    expect(f.read().instances).toHaveLength(1);
    expect(existsSync(xdg)).toBe(false);
    expect(existsSync(home)).toBe(false);
    rmSync(f.registry);
    for (const command of [
      ["init", f.work],
      ["sync", f.work],
    ]) {
      f.ok([...command, "--no-ui-register"]);
      f.ok(command, { env: { ...f.env, FORGE_UI_DISABLE_REGISTRY: "1" } });
      expect(existsSync(f.registry)).toBe(false);
      for (const [flag, value] of [
        ["CI", "1"],
        ["BUN_ENV", "test"],
        ["NODE_ENV", "test"],
      ]) {
        f.ok(command, { env: { ...withXdg, [flag]: value } });
        expect(existsSync(xdg), flag).toBe(false);
        expect(existsSync(home), flag).toBe(false);
        f.ok(command, { env: { ...f.env, [flag]: value } });
        expect(f.read().instances).toHaveLength(1);
        rmSync(f.registry);
      }
    }
    const inTests = join(f.root, "registration.test.ts");
    writeFileSync(
      inTests,
      `import {test} from "bun:test";
       import {initWorkbench,syncWorkbench} from ${JSON.stringify(join(dirname(sourceEntry), "../workbench-ops/install.ts"))};
       test("installation in Bun's test runtime", () => {
         delete process.env.BUN_ENV;
         delete process.env.NODE_ENV;
         initWorkbench({targetDir:${JSON.stringify(f.work)}});
         syncWorkbench({targetDir:${JSON.stringify(f.work)}});
       });`,
    );
    for (const env of [withXdg, f.env, { ...f.env, FORGE_UI_DISABLE_REGISTRY: "1" }]) {
      const run = Bun.spawnSync([process.execPath, "test", inTests], { cwd: f.root, env });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      expect(existsSync(xdg)).toBe(false);
      if (env === f.env) {
        expect(f.read().instances).toHaveLength(1);
        rmSync(f.registry);
      } else expect(existsSync(f.registry)).toBe(false);
    }
    f.ok(["ui", "register"], { env: { ...withXdg, CI: "1", FORGE_UI_DISABLE_REGISTRY: "1" } });
    expect(f.read(xdg).instances).toHaveLength(1);
    expect(f.calls()).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("C02 concurrent successful registration processes are all persisted", async () => {
  const f = adminFixture();
  try {
    const roots = Array.from({ length: 12 }, (_, n) => f.workspace(`concurrent-${n}`, `Concurrent ${n}`));
    const results = await Promise.all(
      roots.map(async (root) => {
        const process = Bun.spawn(["bun", "--preload", f.hostGuard, sourceEntry, "ui", "register", root], {
          cwd: f.work,
          env: f.env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, diagnostic] = await Promise.all([process.exited, new Response(process.stderr).text()]);
        return { root, code, diagnostic };
      }),
    );
    const successful = results.filter(({ code }) => code === 0).map(({ root }) => root);
    expect(successful.length).toBeGreaterThan(0);
    expect(
      f
        .read()
        .instances.map(({ root }) => root)
        .sort(),
    ).toEqual(successful.sort());
    for (const { code, diagnostic } of results) if (code !== 0) expect(diagnostic).toMatch(/registry/i);
    expect(f.calls()).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 20_000);

test("C03 prune distinguishes a missing root from one blocked by EACCES", () => {
  const f = adminFixture();
  const restrictedParent = join(f.root, "restricted");
  try {
    const live = f.workspace("live", "Live");
    const gone = f.workspace("gone", "Gone");
    const restricted = f.workspace("restricted/work", "Restricted");
    const sentinel = join(live, "operator-data");
    writeFileSync(sentinel, "keep me");
    for (const root of [live, gone, restricted]) f.ok(["ui", "register", root]);
    const initial = f.read();
    initial.service = {
      ...initial.service,
      port: 6418,
      kit_root: join(f.root, "kit"),
      kit_version: "0.10.1",
    };
    f.write(initial);
    rmSync(gone, { recursive: true });
    chmodSync(restrictedParent, 0);
    expect(() => statSync(gone)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    let preload: string | undefined;
    if (process.getuid?.() === 0) {
      // A privileged verifier can traverse the mode-000 parent. Inject the same
      // stat failure in the CLI subprocess without mutating global test state.
      preload = join(f.root, "restrict-stat.ts");
      writeFileSync(
        preload,
        `import {mock} from "bun:test";
import * as fs from "node:fs";
const real = {...fs};
mock.module("node:fs", () => ({
  ...real, statSync(path, ...args) {
    if (path === ${JSON.stringify(restricted)}) throw Object.assign(new Error("permission denied"), {code: "EACCES"});
    return real.statSync(path, ...args);
  }
}));`,
      );
    } else expect(() => statSync(restricted)).toThrow(expect.objectContaining({ code: "EACCES" }));
    const result = JSON.parse(f.ok(["ui", "list", "--json"], { preload }));
    expect(result.instances).toEqual([
      { ...initial.instances[0], online: true },
      { ...initial.instances[1], online: false },
      { ...initial.instances[2], online: null },
    ]);
    f.ok(["ui", "prune"], { preload });
    expect(f.read().instances).toEqual([initial.instances[0], initial.instances[2]]);
    f.ok(["ui", "unregister"], { cwd: live });
    expect(f.read().instances).toEqual([initial.instances[2]]);
    expect(f.read().service).toEqual(initial.service);
    expect(readFileSync(sentinel, "utf8")).toBe("keep me");
    expect(f.calls()).toEqual([]);
  } finally {
    if (existsSync(restrictedParent)) chmodSync(restrictedParent, 0o700);
    f.cleanup();
  }
}, 15_000);
