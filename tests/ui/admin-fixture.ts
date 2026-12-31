import { expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import type { Registry } from "../../src/instance-registry/registry";
import { kit, sandbox } from "../helpers/sandbox";

export const sourceEntry = join(kit, "src/bin/cli.ts");
export const timestamp = "2026-01-01T00:00:00.000Z";

/** Bun's userInfo honors HOME, which the suite sets to its temporary test account. */
function accountHome(): string {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", 'console.log(require("node:os").userInfo().homedir)'],
    {
      env: {},
    },
  );
  if (result.exitCode !== 0) throw new Error("Cannot resolve account home: " + result.stderr.toString());
  return realpathSync(result.stdout.toString().trim());
}

/** Use a clean environment and shims for the only two host-management commands. */
export function adminFixture({ temporaryWork = false } = {}) {
  const s = sandbox();
  const root = realpathSync(s.root);
  const registry = join(root, "fixture", "ui-registry.json");
  const xdg = join(root, "xdg");
  const callsPath = join(root, "service-calls.jsonl");
  const statePath = join(root, "launchctl-state");
  const launcherArgsPath = join(root, "launcher-args.jsonl");
  const env = { ...s.env, XDG_CONFIG_HOME: xdg, FORGE_UI_REGISTRY: registry, FAKE_UI_PLATFORM: "darwin" };
  const hostGuard = join(root, "guard-host-actions.ts");
  writeFileSync(
    hostGuard,
    `import {basename, join} from "node:path";
import {appendFileSync} from "node:fs";
if (process.env.FAKE_UI_PLATFORM)
  Object.defineProperty(process, "platform", { value: process.env.FAKE_UI_PLATFORM });
for (const operation of ["spawn", "spawnSync"]) {
  const original = Bun[operation].bind(Bun);
  Bun[operation] = (argv, ...rest) => {
    const command = Array.isArray(argv) ? argv : argv?.cmd;
    const executable = command?.[0];
    const tool = executable && basename(executable);
    if (tool === "launchctl") command[0] = join(${JSON.stringify(s.bin)}, tool);
    if (["open", "xdg-open", "rundll32"].includes(tool)) {
      appendFileSync(${JSON.stringify(launcherArgsPath)}, JSON.stringify(command) + "\\n");
      command[0] = join(${JSON.stringify(s.bin)}, "open");
    }
    return original(argv, ...rest);
  };
}`,
  );
  for (const command of ["open", "launchctl"]) {
    writeFileSync(
      join(s.bin, command),
      `#!${process.execPath}
const [action] = process.argv.slice(2);
const file = Bun.file(${JSON.stringify(callsPath)});
await Bun.write(file, (await file.exists() ? await file.text() : "") +
  JSON.stringify([${JSON.stringify(command)}, ...process.argv.slice(2)]) + "\\n");
if (${JSON.stringify(command)} === "open" && process.env.FAKE_OPEN_FAILURE) {
  console.error("mock browser failed");
  process.exit(7);
}
if (${JSON.stringify(command)} === "launchctl") {
  const state = Bun.file(${JSON.stringify(statePath)});
  if (process.env.FAKE_LAUNCHCTL_FAILURE === action) {
    console.error("mock launchctl failed");
    process.exit(7);
  }
  if (action === "print") {
    if (!(await state.exists()) || await state.text() !== "running") process.exit(113);
    console.log("state = running\\npid = " + (process.env.FAKE_LAUNCHCTL_PID || "4242"));
  } else if (action === "bootstrap" || action === "kickstart") {
    await Bun.write(state, "running");
  } else if (action === "bootout") {
    await Bun.write(state, "stopped");
  } else process.exit(127);
}
`,
      { mode: 0o755 },
    );
  }
  function workspace(path: string, name: string) {
    const target = join(root, path);
    mkdirSync(join(target, ".workbench"), { recursive: true });
    writeFileSync(join(target, ".workbench/workbench.yaml"), stringify({ name, repos: [] }));
    return target;
  }
  // The ordinary workbench exercises default registration outside system temporary trees.
  // Keep account state and all other fixture resources isolated under the sandbox.
  const work = temporaryWork ? s.work : realpathSync(mkdtempSync(join(accountHome(), ".forge-ui-test-")));
  function run(
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv; entry?: string; preload?: string } = {},
  ) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        hostGuard,
        ...(options.preload ? ["--preload", options.preload] : []),
        options.entry ?? sourceEntry,
        ...args,
      ],
      { cwd: options.cwd ?? work, env: options.env ?? env, timeout: 15_000 },
    );
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }
  function ok(args: string[], options?: Parameters<typeof run>[1]) {
    const result = run(args, options);
    expect(result.code, result.out + result.err).toBe(0);
    return result.out;
  }
  function read(path = registry): Registry {
    return JSON.parse(readFileSync(path, "utf8"));
  }
  function write(snapshot: Registry, path = registry) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(snapshot));
  }
  function calls(): string[][] {
    if (!existsSync(callsPath)) return [];
    return readFileSync(callsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  function launcherArgs(): string[][] {
    if (!existsSync(launcherArgsPath)) return [];
    return readFileSync(launcherArgsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  return {
    ...s,
    work,
    cleanup() {
      if (!temporaryWork) rmSync(work, { recursive: true, force: true });
      s.cleanup();
    },
    root,
    registry,
    xdg,
    env,
    statePath,
    hostGuard,
    calls,
    launcherArgs,
    workspace,
    run,
    ok,
    read,
    write,
  };
}
