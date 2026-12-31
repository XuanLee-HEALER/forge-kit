import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { systemInputObservation } from "./system-input-observation";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture } from "./http-fixture";
import { cacheDetail, gitProbe, sample } from "./projection-cache-fixture";
import { projectionFixture } from "./projection-fixture";
import type { TaskDetail } from "../../ui/src/contracts";

isolateHome();

for (const configDisabled of [false, true]) {
  for (const attrsDisabled of [false, true]) {
    test(`G01 system config disabled=${configDisabled}, attributes disabled=${attrsDisabled}`, async () => {
      const f = httpFixture();
      const keys = [
        "HOME",
        "XDG_CONFIG_HOME",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_ATTR_NOSYSTEM",
      ];
      const saved = keys.map((key) => [key, process.env[key]] as const);
      const root = join(f.root, "system");
      const config = join(root, "private/etc/gitconfig");
      const attrs = join(root, "private/etc/gitattributes");
      const home = realpathSync(process.env.HOME!);
      mkdirSync(join(root, "private/etc"), { recursive: true });
      mkdirSync(join(root, "usr/local/etc"), { recursive: true });
      mkdirSync(join(root, "opt/homebrew/etc"), { recursive: true });
      symlinkSync("private/etc", join(root, "etc"));
      writeFileSync(config, "[user]\n\tname = Fixture system\n");
      writeFileSync(join(root, "opt/homebrew/etc/gitconfig"), "[user]\n\tname = Fixture brew\n");
      const probe = gitProbe();
      const fixture = systemInputObservation(root);
      try {
        Object.assign(process.env, {
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          GIT_CONFIG_GLOBAL: "/dev/null",
        });
        delete process.env.GIT_CONFIG_SYSTEM;
        process.env.GIT_CONFIG_NOSYSTEM = configDisabled ? "1" : "0";
        process.env.GIT_ATTR_NOSYSTEM = attrsDisabled ? "1" : "0";
        const w = projectionFixture(f);
        const id = "system-inputs";
        writeFileSync(w.testFile, "Fixture locked test\r\n");
        w.git(w.app.dir, "add", "--", "contract.test");
        w.git(w.app.dir, "commit", "-m", "Lock literal CRLF bytes");
        w.app.head = w.git(w.app.dir, "rev-parse", "HEAD");
        w.open(id);
        w.evidence(id, w.freeze(id));
        w.sync(id);
        f.registry();
        const server = f.start();
        const path = cacheDetail(id);
        let lastRefresh: string | null | undefined;
        const read = async (refresh = false) => {
          fixture.syncEnvironment();
          if (refresh) fixture.advanceRefresh();
          const result = await sample<TaskDetail>(
            f,
            server,
            path,
            probe,
            undefined,
            refresh ? lastRefresh : undefined,
          );
          lastRefresh = result.freshness.refreshed_at;
          return result;
        };
        const cli = (...args: string[]) =>
          Bun.spawnSync(
            [
              process.execPath,
              join(import.meta.dir, "../../src/bin/cli.ts"),
              "ledger",
              ...args,
              id,
              ...(args[0] === "readiness" ? ["--json"] : []),
            ],
            {
              cwd: w.workspace.path,
              env: {
                ...process.env,
                GIT_CONFIG_SYSTEM: config,
                ...(!attrsDisabled && existsSync(attrs)
                  ? {
                      GIT_CONFIG_COUNT: "1",
                      GIT_CONFIG_KEY_0: "core.attributesfile",
                      GIT_CONFIG_VALUE_0: attrs,
                    }
                  : {}),
              },
            },
          );
        const passing = async (refresh = true) => {
          const result = await read(refresh);
          expect(
            result.body.stages.map((stage) => stage.state),
            JSON.stringify(result.body.readiness),
          ).toEqual(["pass", "pass", "pass", "pass"]);
          const actual = cli("spec-status");
          expect(actual.exitCode).toBe(0);
          expect(JSON.parse(actual.stdout.toString())).toMatchObject({
            drift_detected: false,
            drifted_locked_tests: [],
          });
          const readiness = cli("readiness");
          expect(readiness.exitCode).toBe(0);
          expect(JSON.parse(readiness.stdout.toString()).ready).toBe(true);
          expect(result.body.readiness!.state).toBe("pass");
          return result;
        };
        const mutate = async (file: string, value: string, disabled: boolean) => {
          fixture.reset();
          writeFileSync(file, value);
          const result = await read(!disabled);
          const leaf = file.split("/").at(-1)!;
          if (disabled) {
            expect(
              result.body.stages.map((stage) => stage.state),
              JSON.stringify(result.body.readiness),
            ).toEqual(["pass", "pass", "pass", "pass"]);
            expect(result.git).toHaveLength(0);
            expect(fixture.accesses.filter((input) => input.endsWith(`/${leaf}`))).toEqual([]);
            expect(cli("readiness").exitCode).toBe(0);
            const refreshed = await read(true);
            expect(refreshed.body.stages.map((stage) => stage.state)).toEqual([
              "pass",
              "pass",
              "pass",
              "pass",
            ]);
            expect(fixture.accesses.filter((input) => input.endsWith(`/${leaf}`))).toEqual([]);
            expect((await read()).git).toHaveLength(0);
          } else {
            expect(result.git.length).toBeGreaterThan(0);
            expect(result.body.stages.map((stage) => stage.state)).toContain("insufficient");
            const check = cli("readiness");
            expect(check.exitCode).not.toBe(0);
          }
        };
        fixture.reset();
        await passing(false);
        expect(fixture.accesses.includes("/etc/gitconfig")).toBe(!configDisabled);
        expect(fixture.accesses.includes("/opt/homebrew/etc/gitconfig")).toBe(!configDisabled);
        expect(fixture.accesses.includes("/etc/gitattributes")).toBe(!attrsDisabled);
        expect((await read()).git).toHaveLength(0);
        await mutate(config, "[malformed\n", configDisabled);
        writeFileSync(config, "[user]\n\tname = Fixture restored\n");
        await passing();
        expect((await read()).git).toHaveLength(0);
        await mutate(attrs, "*.test text\n", attrsDisabled);
        rmSync(attrs);
        await passing();
        if (!configDisabled && !attrsDisabled) {
          // G02: a passing hot witness must be discarded on an untrusted replacement.
          const snapshot = () => [
            ...["contract.test", ".git/config", ".git/index", ".git/HEAD", ".git/refs/heads/feature"].map(
              (path) => readFileSync(join(w.app.dir, path)).toString("hex"),
            ),
            w.git(w.app.dir, "show-ref"),
          ];
          const before = snapshot();
          const sentinel = join(f.root, "converter-started");
          const unsafe = async () => {
            const result = await read(true);
            expect(result.git.length).toBeGreaterThan(0);
            expect(result.body.stages.map((stage) => stage.state)).toContain("insufficient");
            expect(JSON.stringify(result.body)).not.toContain("PRIVATE_SYSTEM_INPUT_MARKER");
            expect(JSON.stringify(result.body.readiness)).not.toContain(root);
            expect(JSON.stringify(result.body.readiness)).not.toContain(sentinel);
            expect(existsSync(sentinel)).toBe(false);
          };
          writeFileSync(config, `[filter "fixture"]\n\tclean = touch ${sentinel}\n`);
          writeFileSync(attrs, "*.test filter=fixture\n");
          await unsafe();
          rmSync(attrs);
          writeFileSync(config, "[user]\n\tname = Restored\n");
          await passing();
          expect((await read()).git).toHaveLength(0);

          const outside = join(f.root, "PRIVATE_SYSTEM_INPUT_MARKER");
          writeFileSync(outside, "PRIVATE_SYSTEM_INPUT_MARKER\n");
          rmSync(config);
          symlinkSync(outside, config);
          await unsafe();
          rmSync(config);
          await passing();
          writeFileSync(config, "[user]\n\tname = Restored\n");
          await passing();

          const directory = join(root, "private/etc");
          renameSync(directory, directory + ".saved");
          symlinkSync(join(root, "opt/homebrew/etc"), directory);
          await unsafe();
          rmSync(directory);
          renameSync(directory + ".saved", directory);
          await passing();
          expect(snapshot()).toEqual(before);
        }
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
  }
}

test("G04 frozen locks use the current HOME rather than the initial global Git config", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f);
    const id = "runtime-home";
    w.open(id);
    w.evidence(id, w.freeze(id));
    w.sync(id);
    f.registry();
    const initialHome = join(f.root, "initial-home");
    const cleanHome = realpathSync(process.env.HOME!);
    mkdirSync(initialHome);
    writeFileSync(join(initialHome, ".gitconfig"), '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n');
    const serverModule = join(import.meta.dir, "../../src/ui/http/server.ts");
    const { GIT_CONFIG_GLOBAL, ...env }: Record<string, string> = f.env;
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        import { homedir } from "node:os";
        import { startUiServer } from ${JSON.stringify(serverModule)};
        if (homedir() !== process.env.HOME) throw new Error("Wrong initial HOME");
        process.env.HOME = ${JSON.stringify(cleanHome)};
        process.env.XDG_CONFIG_HOME = ${JSON.stringify(join(cleanHome, ".config"))};
        const server = startUiServer(${JSON.stringify(f.options)});
        try {
          const url = "http://127.0.0.1:" + server.port + ${JSON.stringify(cacheDetail(id))};
          const deadline = performance.now() + 8000;
          for (;;) {
            const response = await fetch(url);
            if (!response.ok) throw new Error("HTTP " + response.status);
            const body = await response.json();
            if (!body.freshness.stale) {
              if (body.freshness.refreshing || !Number.isFinite(Date.parse(body.freshness.refreshed_at))) {
                throw new Error("Invalid freshness");
              }
              console.log(JSON.stringify(body));
              break;
            }
            if (performance.now() >= deadline) throw new Error("Runtime HOME projection did not converge");
            await Bun.sleep(25);
          }
        } finally {
          await server.stop(true);
        }
      `,
      ],
      {
        env: {
          ...env,
          PATH: env.PATH.split(":").slice(1).join(":"),
          HOME: initialHome,
          GIT_ATTR_NOSYSTEM: "1",
        },
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const body = JSON.parse(result.stdout.toString()) as TaskDetail;
    expect(body.stages.map(({ state }) => state)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(body.readiness!.state).toBe("pass");
  } finally {
    await f.close();
  }
}, 30_000);
