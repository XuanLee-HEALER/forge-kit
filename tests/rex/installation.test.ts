import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { install, portableFixture, requireSuccess } from "../portable/fixture";
import { cli, rexFixture } from "./fixture";

const userInit = '-- User bindings\nlocal user_binding = "cmd-shift-u"\n';

function reloadCalls(calls: string[][]) {
  return calls.filter((args) => args.join(" ") === "config reload");
}

test("T03-1 installation, repeated installation, uninstall and explicit reload", () => {
  const f = rexFixture();
  try {
    const init = join(f.config, "init.lua");
    const managed = join(f.config, "forge_kit.lua");
    const install = ["rex", "install", "--config-dir", f.config];
    const uninstall = ["rex", "uninstall", "--config-dir", f.config];
    writeFileSync(init, userInit);
    f.ok(...install);
    const original = readFileSync(init, "utf8");
    expect(original).toContain(userInit);
    expect(original.match(/pcall\(require,\s*"forge_kit"\)/g)).toHaveLength(1);
    expect(existsSync(managed)).toBe(true);
    const asset = readFileSync(managed);
    expect(reloadCalls(f.calls())).toHaveLength(1);
    f.clearCalls();
    f.ok(...install, "--no-reload");
    expect(readFileSync(init, "utf8")).toBe(original);
    expect(readFileSync(managed)).toEqual(asset);
    expect(reloadCalls(f.calls())).toHaveLength(0);
    f.ok(...uninstall);
    expect(readFileSync(init, "utf8")).toBe(userInit);
    expect(existsSync(managed)).toBe(false);
    expect(reloadCalls(f.calls())).toHaveLength(1);
    f.clearCalls();
    f.ok(...uninstall, "--no-reload");
    expect(readFileSync(init, "utf8")).toBe(userInit);
    expect(reloadCalls(f.calls())).toHaveLength(0);
  } finally {
    f.cleanup();
  }
});

test("T03-1 default installation touches only private HOME configuration", () => {
  const f = rexFixture();
  try {
    const side = join(f.env.XDG_CONFIG_HOME, "rex");
    mkdirSync(side);
    writeFileSync(join(side, "init.lua"), "-- bypass configuration\n");
    writeFileSync(join(f.config, "init.lua"), userInit);
    f.ok("rex", "install", "--no-reload");
    expect(existsSync(join(f.config, "forge_kit.lua"))).toBe(true);
    expect(readFileSync(join(side, "init.lua"), "utf8")).toBe("-- bypass configuration\n");
    expect(existsSync(join(side, "forge_kit.lua"))).toBe(false);
    f.ok("rex", "uninstall", "--no-reload");
    expect(readFileSync(join(f.config, "init.lua"), "utf8")).toBe(userInit);
    expect(existsSync(join(f.config, "forge_kit.lua"))).toBe(false);
    expect(readFileSync(join(side, "init.lua"), "utf8")).toBe("-- bypass configuration\n");
  } finally {
    f.cleanup();
  }
});

test("T03-2 conflicting asset and init ownership preserve original bytes", () => {
  const f = rexFixture();
  try {
    const init = join(f.config, "init.lua");
    const asset = join(f.config, "forge_kit.lua");
    writeFileSync(init, userInit);
    writeFileSync(asset, "-- unrelated user's module\n");
    const result = f.call("rex", "install", "--config-dir", f.config, "--no-reload");
    expect(result.code).not.toBe(0);
    expect(result.err + result.out).toMatch(/conflict|ownership|unmanaged|non.managed|refus/i);
    f.call("rex", "uninstall", "--config-dir", f.config, "--no-reload");
    expect(readFileSync(init, "utf8")).toBe(userInit);
    expect(readFileSync(asset, "utf8")).toBe("-- unrelated user's module\n");
    rmSync(asset);
    const conflict = userInit + 'local ok = pcall(require, "forge_kit")\n';
    writeFileSync(init, conflict);
    const rejected = f.call("rex", "install", "--config-dir", f.config, "--no-reload");
    expect(rejected.code).not.toBe(0);
    expect(rejected.err + rejected.out).toMatch(/conflict|ownership|unmanaged|non.managed|refus/i);
    f.call("rex", "uninstall", "--config-dir", f.config, "--no-reload");
    expect(readFileSync(init, "utf8")).toBe(conflict);
    expect(existsSync(asset)).toBe(false);
  } finally {
    f.cleanup();
  }
});

function revision(f: ReturnType<typeof rexFixture>, rev: number, reloadFailure = false) {
  f.setMock(`if (args[0] === 'version') console.log('Rex 1.0.1 rev ${rev}');
    else if (args[0] === 'whoami') console.log(JSON.stringify({api_revision:${rev}}));
    else if (args[0] === 'do') console.log(JSON.stringify({status:'available',client_verified:true}));
    else if (args.join(' ') === 'config reload') process.exit(${reloadFailure ? 1 : 0});
    else process.exit(1);`);
}

test("T03-2 reload failure is distinguished from successful file installation", () => {
  const f = rexFixture();
  try {
    revision(f, 31, true);
    const installed = f.call("rex", "install", "--config-dir", f.config);
    expect(JSON.parse(installed.out)).toMatchObject({
      changed: true,
      reload: "failed",
      managed: { complete: true },
    });
    expect(installed.out + installed.err).toMatch(/failed|retry/i);
    f.env.REX_BLOCK = "fixture-pane";
    expect(JSON.parse(f.ok("rex", "status", "--json")).managed.complete).toBe(true);
    revision(f, 31);
    const reloaded = f.run([f.mock, "config", "reload"]);
    expect(reloaded.code).toBe(0);
    expect(JSON.parse(f.ok("rex", "status", "--json")).ask_available).toBe(true);
  } finally {
    f.cleanup();
  }
});

test("T03-3 status and doctor distinguish environment, missing setup and API revisions", () => {
  const f = rexFixture();
  try {
    f.ok("init", f.work);
    const status = () => JSON.parse(f.ok("rex", "status", "--json"));
    const doctor = () => JSON.parse(f.ok("doctor", "--json"));
    revision(f, 31);
    expect(status()).toMatchObject({ in_rex: false, cli: { available: true }, ask_available: false });
    expect(doctor()).toMatchObject({ ok: true, rex: { in_rex: false, ask_available: false } });
    f.env.REX_BLOCK = "fixture-pane";
    expect(status()).toMatchObject({
      in_rex: true,
      api: { revision: 31, custom_ui: true },
      managed: { complete: false },
      ask_available: false,
    });
    expect(doctor().rex.managed.complete).toBe(false);
    expect(existsSync(join(f.config, "forge_kit.lua"))).toBe(false);
    f.install();
    const init = readFileSync(join(f.config, "init.lua"));
    const asset = readFileSync(join(f.config, "forge_kit.lua"));
    for (const rev of [16, 17, 31]) {
      revision(f, rev);
      f.clearCalls();
      expect(status()).toMatchObject({
        in_rex: true,
        api: { revision: rev, custom_ui: rev >= 17 },
        managed: { complete: true },
        ask_available: rev >= 17,
      });
      expect(doctor()).toMatchObject({
        ok: true,
        rex: { api: { revision: rev, custom_ui: rev >= 17 }, ask_available: rev >= 17 },
      });
      expect(f.ok("rex", "status")).toContain(String(rev));
      expect(reloadCalls(f.calls())).toEqual([]);
    }
    rmSync(f.mock);
    expect(status()).toMatchObject({ cli: { available: false }, ask_available: false });
    expect(doctor()).toMatchObject({ ok: true, rex: { cli: { available: false }, ask_available: false } });
    expect(readFileSync(join(f.config, "init.lua"))).toEqual(init);
    expect(readFileSync(join(f.config, "forge_kit.lua"))).toEqual(asset);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("runtime T01: version stdout supplies API revision and preserves previous revision sources", () => {
  const f = rexFixture();
  try {
    f.ok("init", f.work);
    f.install();
    f.env.REX_BLOCK = "fixture-pane";
    const version = "Rex 1.0.1\nAPI revision: 31";
    const cases = [
      [version, {}, { status: "unverified" }, 31, false, true],
      [version, {}, { status: "available", client_verified: true }, 31, true, true],
      ["Rex 1.0.1", { api_revision: 31 }, { status: "unverified" }, 31, false, true],
      ["Rex 1.0.1", { apiRevision: 31 }, { status: "unverified" }, 31, false, true],
      ["Rex 1.0.1", { revision: 31 }, { status: "unverified" }, 31, false, true],
      ["Rex 1.0.1", {}, { status: "unverified", revision: 31 }, 31, false, true],
      [version, { api_revision: 16 }, { status: "available", client_verified: true }, 16, false, false],
      [version, {}, { status: "failed" }, 31, false, false],
      [version, {}, { status: "unsupported" }, 31, false, false],
      [version, {}, { status: "unverified" }, 31, false, true],
    ] as const;
    for (const [text, identity, probe, revision, available, attemptable] of cases) {
      f.setMock(`
        if (args.join(" ") === "version") console.log(${JSON.stringify(text)});
        else if (args.join(" ") === "whoami --json") console.log(JSON.stringify(${JSON.stringify(identity)}));
        else if (args[0] === "block" && args[1] === "call") console.log(JSON.stringify({cwd:${JSON.stringify(f.work)}}));
        else if (args[0] === "do" && args[1] === "forge_ask_pick" && JSON.parse(args[3]).probe === true) console.log(JSON.stringify(${JSON.stringify(probe)}));
        else process.exit(1);
      `);
      f.clearCalls();
      expect(JSON.parse(f.ok("rex", "status", "--json"))).toMatchObject({
        cli: { available: true, version: text },
        api: { revision, custom_ui: revision >= 17 && probe.status !== "unsupported" },
        managed: { complete: true },
        ask_attemptable: attemptable,
        ask_available: available,
      });
      expect(f.calls()[0]).toEqual(["version"]);
      expect(f.calls().some((args) => args.includes("write"))).toBe(false);
    }
    f.setMock("process.exit(1)");
    expect(JSON.parse(f.ok("rex", "status", "--json"))).toMatchObject({
      cli: { available: false },
      ask_attemptable: false,
      ask_available: false,
    });
  } finally {
    f.cleanup();
  }
}, 30_000);

test("runtime wiring: installed Action executes the trusted launcher without a PATH forge", () => {
  const f = rexFixture();
  try {
    f.ok("init", f.work);
    const cwd = realpathSync(f.work);
    const bin = join(f.root, "trusted path", ".workbench", "bin");
    mkdirSync(bin, { recursive: true });
    const bundle = join(bin, "cli.js");
    // The entrypoint runs the real CLI with the same Bun.main layout as a managed installation.
    writeFileSync(bundle, `import ${JSON.stringify(cli)};\n`);
    const launcher = join(bin, "forge");
    const log = join(f.root, "launcher-log");
    writeFileSync(
      launcher,
      '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" >> "$LAUNCHER_LOG"\nexec bun "$(dirname "$0")/cli.js" "$@"\n',
      { mode: 0o755 },
    );
    f.env.LAUNCHER_LOG = log;
    const untrusted = join(cwd, "forge");
    writeFileSync(untrusted, '#!/bin/sh\nprintf "unexpected\\n" >> "$LAUNCHER_LOG"\nexit 1\n', {
      mode: 0o755,
    });
    const run = (argv: string[]) => {
      const result = f.run(argv);
      expect(result.code, result.err + result.out).toBe(0);
      return result.out;
    };
    const invoke = (...args: string[]) => run([process.execPath, bundle, ...args]);
    const installed = JSON.parse(invoke("rex", "install", "--no-reload"));
    expect(installed.managed).toMatchObject({ current: true, complete: true });
    expect(JSON.parse(invoke("rex", "install", "--no-reload"))).toMatchObject({ changed: false });
    expect(JSON.parse(f.ok("rex", "status", "--json")).managed).toMatchObject({
      current: true,
      complete: true,
    });
    const lua = Bun.which("lua");
    if (!lua) throw new Error("Rex Action tests require Lua");
    const probe = [lua, join(import.meta.dir, "launcher-probe.lua"), f.config, cwd, realpathSync(launcher)];
    expect(run(probe).trim()).toBe("unverified");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      cwd,
      "rex",
      "navigation",
      "--json",
      "--root-only",
    ]);
    // A PATH containing the working directory must still invoke only the trusted executable.
    f.env.PATH = `${cwd}:${f.env.PATH}`;
    expect(run(probe).trim()).toBe("unverified");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      cwd,
      "rex",
      "navigation",
      "--json",
      "--root-only",
      cwd,
      "rex",
      "navigation",
      "--json",
      "--root-only",
    ]);
    const asset = join(f.config, "forge_kit.lua");
    const original = readFileSync(asset, "utf8");
    writeFileSync(asset, original + "\n-- tampered\n");
    expect(JSON.parse(f.ok("rex", "status", "--json")).managed).toMatchObject({
      current: false,
      complete: false,
    });
    expect(JSON.parse(invoke("rex", "install", "--no-reload"))).toMatchObject({
      changed: true,
      managed: { current: true, complete: true },
    });
    expect(readFileSync(asset, "utf8")).toBe(original);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("runtime wiring: the official portable installation supplies a trusted launcher with no PATH forge", () => {
  const f = rexFixture();
  try {
    f.ok("init", f.work);
    const portable = { ...f, ok: (argv: string[], cwd?: string) => requireSuccess(f.run(argv, cwd)) };
    const fixture = portableFixture(portable);
    requireSuccess(install(portable, fixture, ["--local", fixture.archive]));
    const cwd = realpathSync(f.work);
    const entry = join(f.home, ".local", "bin", "forge");
    const launcher = realpathSync(entry);
    expect(launcher).toMatch(/\/releases\/v\d+\.\d+\.\d+\/bin\/forge$/);
    expect(Bun.which("forge", { PATH: f.env.PATH })).toBeNull();
    const invoke = (...args: string[]) => requireSuccess(f.run([entry, ...args]));
    const installed = JSON.parse(invoke("rex", "install", "--no-reload"));
    expect(installed).toMatchObject({ changed: true, managed: { current: true, complete: true } });
    const asset = join(f.config, "forge_kit.lua");
    const original = readFileSync(asset, "utf8");
    expect(JSON.parse(invoke("rex", "install", "--no-reload"))).toMatchObject({ changed: false });
    const status = () => JSON.parse(f.ok("rex", "status", "--json")).managed;
    expect(status()).toMatchObject({ current: true, complete: true });
    expect(JSON.parse(requireSuccess(f.run([f.forge, "rex", "status", "--json"]))).managed).toMatchObject({
      current: true,
      complete: true,
    });
    expect(JSON.parse(f.ok("rex", "install", "--no-reload"))).toMatchObject({ changed: false });
    expect(readFileSync(asset, "utf8")).toBe(original);
    const lua = Bun.which("lua");
    if (!lua) throw new Error("Rex Action tests require Lua");
    const probe = [lua, join(import.meta.dir, "launcher-probe.lua"), f.config, cwd, launcher];
    expect(requireSuccess(f.run(probe)).trim()).toBe("unverified");
    const untrusted = join(cwd, "forge");
    const log = join(f.root, "unexpected-forge");
    f.env.UNTRUSTED_LOG = log;
    writeFileSync(untrusted, '#!/bin/sh\nprintf unexpected >> "$UNTRUSTED_LOG"\nexit 1\n', { mode: 0o755 });
    f.env.PATH = `${cwd}:${f.env.PATH}`;
    expect(requireSuccess(f.run(probe)).trim()).toBe("unverified");
    expect(existsSync(log)).toBe(false);
    const marker = join(launcher, "../../.forge-install.json");
    const markerBytes = readFileSync(marker);
    rmSync(marker);
    expect(status()).toMatchObject({ current: false, complete: false });
    writeFileSync(marker, markerBytes, { mode: 0o600 });
    expect(status()).toMatchObject({ current: true, complete: true });
    const manifest = join(launcher, "../../kit.toml");
    const manifestBytes = readFileSync(manifest);
    writeFileSync(manifest, Buffer.concat([manifestBytes, Buffer.from("\n# unexpected edit\n")]));
    expect(status()).toMatchObject({ current: false, complete: false });
    writeFileSync(manifest, manifestBytes);
    expect(status()).toMatchObject({ current: true, complete: true });
    writeFileSync(asset, original + "\n-- tampered\n");
    expect(status()).toMatchObject({ current: false, complete: false });
    expect(JSON.parse(invoke("rex", "install", "--no-reload"))).toMatchObject({
      changed: true,
      managed: { current: true, complete: true },
    });
    expect(readFileSync(asset, "utf8")).toBe(original);
  } finally {
    f.cleanup();
  }
}, 120_000);
