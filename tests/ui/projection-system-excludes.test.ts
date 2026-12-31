import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskDetail } from "../../ui/src/contracts";
import { systemInputObservation } from "./system-input-observation";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, writeFixtureFile } from "./http-fixture";
import { cacheDetail, gitProbe, sample } from "./projection-cache-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

test("G03 system excludes follow Git precedence and invalidate warm evidence on effective changes", async () => {
  const f = httpFixture();
  const keys = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  const root = join(f.root, "system");
  const config = join(root, "private/etc/gitconfig");
  mkdirSync(join(root, "private/etc"), { recursive: true });
  symlinkSync("private/etc", join(root, "etc"));
  const home = realpathSync(process.env.HOME!);
  const xdg = join(home, ".config");
  const global = join(home, ".gitconfig");
  const artifact = "generated.test";
  const systemConfig = (path: string) => writeFileSync(config, `[core]\n\texcludesFile = ${path}\n`);
  const probe = gitProbe();
  const fixture = systemInputObservation(root);
  try {
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_NOSYSTEM: "0" });
    delete process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_SYSTEM = "/etc/gitconfig";
    const cliEnv: Record<string, string> = f.env;
    Object.assign(cliEnv, {
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      GIT_CONFIG_SYSTEM: config,
      GIT_CONFIG_NOSYSTEM: "0",
    });
    delete cliEnv.GIT_CONFIG_GLOBAL;
    writeFixtureFile(join(xdg, "git/ignore"), "/different.test\n");
    const w = projectionFixture(f);
    // Keep the file outside the locked-test scan and its parent in the Git layout during removal.
    const excludes = join(w.app.dir, ".git/system-fixture/excludes");
    writeFixtureFile(excludes, `/${artifact}\n`);
    systemConfig(excludes);
    const id = "system-excludes";
    writeFixtureFile(join(w.app.dir, artifact), "Generated output\n");
    expect(w.git(w.app.dir, "check-ignore", "--", artifact)).toBe(artifact);
    w.open(id);
    // Native Git in the freeze operation needs the physical fixture path, while Observatory
    // discovers the fixed system candidates through the process-local filesystem witness.
    process.env.GIT_CONFIG_SYSTEM = config;
    try {
      w.evidence(id, w.freeze(id, ["*.test"]));
    } finally {
      process.env.GIT_CONFIG_SYSTEM = "/etc/gitconfig";
    }
    w.sync(id);
    f.registry();
    const server = f.start();
    let lastRefresh: string | null | undefined;
    const read = async (refresh = false) => {
      fixture.syncEnvironment();
      if (refresh) fixture.advanceRefresh();
      const result = await sample<TaskDetail>(
        f,
        server,
        cacheDetail(id),
        probe,
        undefined,
        refresh ? lastRefresh : undefined,
      );
      lastRefresh = result.freshness.refreshed_at;
      return result;
    };
    const unchanged = { drift_detected: false, drifted_locked_tests: [] as string[] };
    const drift = { drift_detected: true, drifted_locked_tests: [`app/${artifact}`] };
    const assertAgreement = async (expected: typeof unchanged, refresh = true) => {
      const result = await read(refresh);
      const cliStatus = w.call("ledger", "spec-status", id);
      expect(cliStatus.exitCode).toBe(0);
      const status = JSON.parse(cliStatus.stdout.toString());
      expect(Object.keys(status.locked_test_files)).toEqual(["app/contract.test"]);
      expect(status).toMatchObject(expected);
      expect(result.body.spec).toMatchObject(expected);
      const cliReady = w.call("ledger", "readiness", id, "--json");
      expect(cliReady.exitCode).toBe(expected.drift_detected ? 1 : 0);
      expect(JSON.parse(cliReady.stdout.toString()).ready).toBe(!expected.drift_detected);
      expect(result.body.readiness!.state).toBe(expected.drift_detected ? "fail" : "pass");
      if (!expected.drift_detected)
        expect(result.body.stages.map((stage) => stage.state)).toEqual(["pass", "pass", "pass", "pass"]);
      return result;
    };
    await assertAgreement(unchanged, false);
    expect((await read()).git).toHaveLength(0);

    // The system selection takes precedence over the default XDG ignore file, including /dev/null.
    writeFileSync(join(xdg, "git/ignore"), `/${artifact}\n`);
    systemConfig("/dev/null");
    expect((await assertAgreement(drift)).git.length).toBeGreaterThan(0);
    systemConfig(excludes);
    expect((await assertAgreement(unchanged)).git.length).toBeGreaterThan(0);
    writeFileSync(excludes, "/different.test\n");
    expect((await assertAgreement(drift)).git.length).toBeGreaterThan(0);
    writeFileSync(excludes, `/${artifact}\n`);
    await assertAgreement(unchanged);

    // A higher-priority global rule overrides the effective system selector.
    const globalExcludes = join(home, "global-excludes");
    writeFixtureFile(globalExcludes, "/different.test\n");
    writeFixtureFile(global, `[core]\n\texcludesFile = ${globalExcludes}\n`);
    writeFixtureFile(join(xdg, "git/config"), `[core]\n\texcludesFile = ${excludes}\n`);
    await assertAgreement(drift);
    const localExcludes = join(w.app.dir, ".git/local-excludes");
    writeFixtureFile(localExcludes, `/${artifact}\n`);
    w.git(w.app.dir, "config", "core.excludesFile", localExcludes);
    await assertAgreement(unchanged);
    w.git(w.app.dir, "config", "--unset", "core.excludesFile");
    await assertAgreement(drift);
    rmSync(global);
    await assertAgreement(unchanged);
    rmSync(join(xdg, "git/config"));
    await assertAgreement(unchanged);

    // Disabling the system input must suppress both file access and cache invalidation.
    systemConfig("/dev/null");
    expect((await assertAgreement(drift)).git.length).toBeGreaterThan(0);
    delete process.env.GIT_CONFIG_SYSTEM;
    const ambiguous = await read(true);
    expect(ambiguous.body.stages.map((stage) => stage.state)).toContain("insufficient");
    expect(ambiguous.body.readiness!.state).not.toBe("pass");
    process.env.GIT_CONFIG_SYSTEM = "/etc/gitconfig";
    await assertAgreement(drift);
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    const cliWithoutSystem = (...args: string[]) =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/bin/cli.ts"), "ledger", ...args], {
        cwd: w.workspace.path,
        env: { ...cliEnv, PATH: cliEnv.PATH.split(":").slice(1).join(":"), GIT_CONFIG_NOSYSTEM: "1" },
      });
    expect((await read(true)).body.spec).toMatchObject(unchanged);
    const disabledStatus = cliWithoutSystem("spec-status", id);
    expect(disabledStatus.exitCode).toBe(0);
    expect(JSON.parse(disabledStatus.stdout.toString())).toMatchObject(unchanged);
    const disabledReady = cliWithoutSystem("readiness", id, "--json");
    expect(disabledReady.exitCode).toBe(0);
    expect(JSON.parse(disabledReady.stdout.toString()).ready).toBe(true);
    expect((await read()).git).toHaveLength(0);
    fixture.reset();
    systemConfig(excludes);
    rmSync(excludes);
    const disabled = await read();
    expect(disabled.body.spec).toMatchObject(unchanged);
    expect(disabled.body.readiness!.state).toBe("pass");
    expect(disabled.git).toHaveLength(0);
    const refreshedDisabled = await read(true);
    expect(refreshedDisabled.body.spec).toMatchObject(unchanged);
    expect(refreshedDisabled.body.readiness!.state).toBe("pass");
    expect((await read()).git).toHaveLength(0);
    expect(fixture.accesses.filter((path) => path.endsWith("/gitconfig"))).toEqual([]);
    expect(cliWithoutSystem("readiness", id, "--json").exitCode).toBe(0);
    process.env.GIT_CONFIG_NOSYSTEM = "0";
    systemConfig("/dev/null");
    expect((await assertAgreement(drift)).git.length).toBeGreaterThan(0);
    systemConfig(excludes);
    writeFileSync(excludes, `/${artifact}\n`);
    expect((await assertAgreement(unchanged)).git.length).toBeGreaterThan(0);
    expect((await read()).git).toHaveLength(0);

    // An explicit system selection outside the checkout cannot enter the read dependencies.
    const outside = join(f.root, "PRIVATE_EXCLUDES_MARKER");
    writeFileSync(outside, `/${artifact}\n`);
    fixture.reset();
    systemConfig(outside);
    const rejected = await read(true);
    expect(rejected.git.length).toBeGreaterThan(0);
    expect(rejected.body.stages.map((stage) => stage.state)).toContain("insufficient");
    expect(rejected.body.readiness!.state).not.toBe("pass");
    expect(JSON.stringify(rejected.body)).not.toContain("PRIVATE_EXCLUDES_MARKER");
    expect(fixture.paths("track").includes(outside)).toBe(false);
    expect(fixture.paths("openSync").includes(outside)).toBe(false);
    expect(fixture.paths("readFileSync").includes(outside)).toBe(false);
    expect(rejected.git.flat().some((arg) => arg.includes(outside))).toBe(false);
    systemConfig(excludes);
    await assertAgreement(unchanged);
    expect(fixture.paths("track").includes(excludes)).toBe(true);
    expect(fixture.paths("openSync").includes(excludes)).toBe(true);
    expect((await read()).git).toHaveLength(0);

    // A system-selected file replaced by a symlink must invalidate previously passing proof.
    rmSync(excludes);
    symlinkSync(outside, excludes);
    const unsafe = await read(true);
    expect(unsafe.git.length).toBeGreaterThan(0);
    expect(unsafe.body.stages.map((stage) => stage.state)).toContain("insufficient");
    expect(unsafe.body.readiness!.state).not.toBe("pass");
    expect(JSON.stringify(unsafe.body)).not.toContain("PRIVATE_EXCLUDES_MARKER");
    rmSync(excludes);
    writeFileSync(excludes, `/${artifact}\n`);
    await assertAgreement(unchanged);
  } finally {
    await f.close();
    fixture.restore();
    probe.restore();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      expect(process.env[key]).toBe(value);
    }
  }
}, 45_000);
