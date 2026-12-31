import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { GitRead } from "../../src/git/read-policy";
import { join } from "node:path";
import { installSystemInputFixture } from "../git/system-input-fixture";

const keys = [
  "HOME",
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_ATTR_NOSYSTEM",
];

/** Map system Git inputs in both fixture and real background processes, with a controllable fixture environment. */
export function systemInputObservation(root: string) {
  const local: [string, string][] = [];
  const record = (kind: string, path: unknown) => {
    if (typeof path === "string") local.push([kind, path]);
  };
  const fixture = installSystemInputFixture(root, (path) => record("openSync", path));
  const track = GitRead.prototype.track;
  const trackSpy = spyOn(GitRead.prototype, "track").mockImplementation(function (this: GitRead, path) {
    record("track", path);
    return track.call(this, path);
  });
  const readFile = fs.readFileSync;
  const readSpy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFile>) => {
    record("readFileSync", args[0]);
    return Reflect.apply(readFile, fs, args);
  }) as typeof readFile);
  const state = join(root, "environment.json");
  const log = join(root, "accesses.jsonl");
  let offset = 0;
  function entries(): [string, string][] {
    if (!existsSync(log)) return [];
    const text = readFileSync(log, "utf8");
    return text
      .slice(0, text.lastIndexOf("\n") + 1)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  const spawn = Bun.spawn;
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    const [argv, options] = args;
    if (Array.isArray(argv) && argv.some((arg) => arg.endsWith("/src/ui/http/server.ts"))) {
      return Reflect.apply(spawn, Bun, [
        [
          argv[0],
          "--preload",
          join(import.meta.dir, "system-input-observation-preload.ts"),
          ...argv.slice(1),
        ],
        {
          ...(options as object | undefined),
          env: {
            ...process.env,
            ...(options as { env?: NodeJS.ProcessEnv } | undefined)?.env,
            FORGE_FIXTURE_SYSTEM_ROOT: root,
          },
        },
      ]);
    }
    return Reflect.apply(spawn, Bun, args);
  }) as typeof Bun.spawn;
  // These tests exercise input semantics, not refresh latency. Advance only the HTTP
  // process's elapsed clock through its normal refresh window; workers are unmodified.
  const now = Date.now;
  let elapsed = 0;
  let lastEnvironment: string | undefined;
  const clock = spyOn(Date, "now").mockImplementation(() => now() + elapsed);
  return {
    syncEnvironment() {
      const environment = JSON.stringify(
        Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null])),
      );
      if (environment === lastEnvironment) return;
      writeFileSync(state + ".next", environment);
      renameSync(state + ".next", state);
      lastEnvironment = environment;
    },
    advanceRefresh() {
      elapsed += 30_001;
    },
    reset() {
      offset = entries().length;
      fixture.accesses.length = 0;
      local.length = 0;
    },
    paths(kind: string) {
      return entries()
        .slice(offset)
        .concat(local)
        .filter(([type]) => type === kind)
        .map(([, path]) => path);
    },
    get accesses() {
      return this.paths("system").concat(fixture.accesses);
    },
    restore() {
      Bun.spawn = spawn;
      clock.mockRestore();
      readSpy.mockRestore();
      trackSpy.mockRestore();
      fixture.restore();
    },
  };
}
