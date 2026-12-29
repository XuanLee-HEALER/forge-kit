import { expect } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

const runnerScript = "scripts/test-all.ts";
export const runnerScripts = [
  runnerScript,
  "scripts/test-environment.ts",
  "scripts/test-suite-plan.ts",
  "scripts/test-suite-weights.ts",
  "scripts/test-suite-scheduling.ts",
];
const waitMs = 8_000;

type TestOptions = {
  blocked?: boolean;
  fail?: boolean;
  descendant?: boolean;
  inspect?: string;
  extra?: string;
};

type Start = {
  file: string;
  shard: number;
  shards: number;
  pid: number;
  descendant: number | null;
  bundle: string;
  archive: string | null;
  historicalCache: string | null;
  installCache: string | null;
};

/** Poll a synchronous predicate until it succeeds, propagating errors or reporting the description on timeout. */
export async function waitFor(predicate: () => boolean, description: string) {
  const deadline = performance.now() + waitMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("Timed out waiting for " + description);
    await Bun.sleep(20);
  }
}

/** Read the parent PID and command from ps, mark zombies as stopped, and return null if no row can be parsed. */
export function processInfo(pid: number) {
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "ppid=", "-o", "stat=", "-o", "command="]);
  const line = result.stdout.toString().trim();
  const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(line);
  return match ? { parent: Number(match[1]), running: !match[2].startsWith("Z"), command: match[3] } : null;
}

/** Return the highest runner match on the child's ancestry up to parent, or undefined if the chain or match is missing. */
export function runnerPid(parent: number, child: number) {
  let runner: number | undefined;
  for (let pid = child; pid > 1; ) {
    const info = processInfo(pid);
    if (!info) break;
    if (info.command.endsWith(runnerScript) || info.command.includes(runnerScript + " ")) runner = pid;
    if (pid === parent) return runner;
    pid = info.parent;
  }
}

/** Kill a PID that ps reports as running, tolerating its exit before the signal is sent. */
function killIfRunning(pid: number) {
  if (!processInfo(pid)?.running) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Build an isolated copy of the real runner and replace the build with a probe for bundle preparation. */
function suiteFixture() {
  const s = sandbox();
  const temporary = join(s.root, "tmp");
  const unrelated = "forge-test-suite-unrelated";
  const eventLog = join(s.root, "started");
  const completionLog = join(s.root, "completed");
  const release = join(s.root, "release-tests");
  const buildLog = join(s.root, "build-log");
  mkdirSync(temporary);
  mkdirSync(join(temporary, unrelated));
  writeFileSync(eventLog, "");
  writeFileSync(completionLog, "");
  writeFileSync(buildLog, "");
  const manifest = JSON.parse(readFileSync(join(kit, "package.json"), "utf8"));
  writeFileSync(
    join(s.work, "package.json"),
    JSON.stringify({
      scripts: { "test:all": manifest.scripts["test:all"], "test:unit": manifest.scripts["test:unit"] },
    }),
  );
  for (const path of [...runnerScripts, "tests/helpers/git-tool.ts"]) {
    const target = join(s.work, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(kit, path), target);
  }
  mkdirSync(join(s.work, "node_modules"));
  symlinkSync(join(kit, "node_modules/commander"), join(s.work, "node_modules/commander"));
  // Keep the runner's build invocation and bundle contract while using a tiny delivery test.
  writeFileSync(
    join(s.work, "scripts/build.ts"),
    `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(process.env.SUITE_BUILD_LOG, "build\\n");
while (process.env.SUITE_HOLD_BUILD && !existsSync(process.env.SUITE_HOLD_BUILD)) await Bun.sleep(20);
if (process.env.SUITE_FAIL_BUILD) throw new Error("fixture build refused");
await Bun.write(process.argv[2] + "/cli.js", "export {};");
`,
  );

  function starts(): Start[] {
    return readFileSync(eventLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  const runs: Bun.Subprocess<"ignore", "pipe", "pipe">[] = [];
  return {
    /** Write a synthetic job that records its start before waiting or failing as requested. */
    add(file: string, options: TestOptions = {}) {
      const source = join(s.work, file);
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(
        source,
        `import { test, expect } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
test("suite scheduling fixture", async () => {
  const descendant = ${options.descendant === true}
    ? Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        stdin: "ignore", stdout: "ignore", stderr: "ignore",
      })
    : null;
  appendFileSync(process.env.SUITE_EVENT_LOG, JSON.stringify({
    file: ${JSON.stringify(file)},
    shard: Number(process.env.FORGE_DELIVERY_SHARD),
    shards: Number(process.env.FORGE_DELIVERY_SHARDS),
    pid: process.pid,
    descendant: descendant?.pid ?? null,
    bundle: existsSync(process.env.FORGE_TEST_CLI_BUNDLE) ? readFileSync(process.env.FORGE_TEST_CLI_BUNDLE, "utf8") : "",
    archive: process.env.FORGE_V6_TEST_ARCHIVE ?? null,
    historicalCache: process.env.FORGE_TEST_HISTORICAL_BUN_CACHE ?? null,
    installCache: process.env.BUN_INSTALL_CACHE_DIR ?? null,
  }) + "\\n");
  appendFileSync(process.env.SUITE_COMPLETION_LOG, JSON.stringify({
    event: "start", file: ${JSON.stringify(file)}, shard: Number(process.env.FORGE_DELIVERY_SHARD), shards: Number(process.env.FORGE_DELIVERY_SHARDS),
  }) + "\\n");
  try {
    while (${options.blocked === true} && !existsSync(process.env.SUITE_RELEASE)) await Bun.sleep(20);
    ${options.inspect ?? ""}
    expect(${options.fail === true}).toBe(false);
  } finally {
    descendant?.kill();
    appendFileSync(process.env.SUITE_COMPLETION_LOG, JSON.stringify({
      event: "finish", file: ${JSON.stringify(file)}, shard: Number(process.env.FORGE_DELIVERY_SHARD), shards: Number(process.env.FORGE_DELIVERY_SHARDS),
    }) + "\\n");
  }
}, 15_000);
${options.extra ?? ""}
`,
      );
    },
    work: s.work,
    root: s.root,
    bin: s.bin,
    temporary,
    privateFile: s.privateFile,
    buildCount: () => readFileSync(buildLog, "utf8").split("\n").filter(Boolean).length,
    /** Launch the copied runner and track the child for cleanup while collecting both output streams. */
    run(
      files: string[],
      workers?: string,
      script = "test:all",
      overrides?: NodeJS.ProcessEnv,
      preload?: string,
    ) {
      const env = {
        ...s.env,
        TMPDIR: temporary,
        SUITE_EVENT_LOG: eventLog,
        SUITE_COMPLETION_LOG: completionLog,
        SUITE_RELEASE: release,
        SUITE_BUILD_LOG: buildLog,
        FORGE_TEST_WORKERS: workers,
        ...overrides,
      };
      const command = preload
        ? [process.execPath, "--preload", preload, runnerScript]
        : script === "just"
          ? ["just", "test-all"]
          : script === "historical"
            ? [process.execPath, "scripts/test-with-historical-fixtures.ts"]
            : [process.execPath, "run", script];
      const child = Bun.spawn([...command, ...files], {
        cwd: s.work,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      runs.push(child);
      const result = Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      let finished = false;
      const finish = () => {
        finished = true;
      };
      void result.then(finish, finish);
      return {
        child,
        /** Wait within the fixture deadline for exit and both streams, then return the code and combined output. */
        async result() {
          await waitFor(() => finished, "suite exit and output");
          const [code, stdout, stderr] = await result;
          return { code, output: stdout + stderr };
        },
      };
    },
    starts,
    events: () =>
      readFileSync(completionLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as Pick<Start, "file" | "shard" | "shards"> & { event: "start" | "finish" },
        ),
    release: () => writeFileSync(release, ""),
    temporaryEntries: () => readdirSync(temporary).sort(),
    unrelated,
    /** Stop tracked runs and recorded jobs, then remove the sandbox even if process cleanup fails. */
    async cleanup() {
      try {
        const active = starts().filter(({ pid, descendant }) => processInfo(pid)?.running || descendant);
        for (const run of runs) {
          if (run.exitCode !== null || run.signalCode !== null) continue;
          for (const { pid } of active) {
            const runner = runnerPid(run.pid, pid);
            if (runner) {
              killIfRunning(runner);
              break;
            }
          }
          killIfRunning(run.pid);
        }
        for (const { pid, descendant } of active) {
          killIfRunning(pid);
          if (descendant) killIfRunning(descendant);
        }
        await Promise.all(runs.map((run) => run.exited));
      } finally {
        s.cleanup();
      }
    },
  };
}

/** Run the callback in a fresh suite and await cleanup even if the callback fails. Cleanup errors take precedence. */
export async function withSuite(run: (suite: ReturnType<typeof suiteFixture>) => Promise<void>) {
  const suite = suiteFixture();
  try {
    await run(suite);
  } finally {
    await suite.cleanup();
  }
}

/** Require a single test:all JSON summary line and parse it, failing on a missing, duplicate, or malformed report. */
export function summary(output: string) {
  const reports = [...output.matchAll(/^test:all (\{.*\})$/gm)];
  expect(reports, output).toHaveLength(1);
  return JSON.parse(reports[0][1]) as {
    pass: number;
    fail: number;
    skip: number;
    wall_ms: number;
    workers: number;
    flaky_recovered: string[];
  };
}
