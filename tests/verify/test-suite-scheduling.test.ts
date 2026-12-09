import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

const runnerScript = "scripts/test-all.ts";
const delivery = "tests/ship/delivery.test.ts";
const ordinary = ["tests/aaa/first.test.ts", "tests/aaa/second.test.ts", "tests/aaa/third.test.ts"];
const measuredLongest = [
  "tests/verify/failure-fingerprint-waiver.test.ts",
  "tests/verify/configuration-and-evidence.test.ts",
  "tests/ledger/review-coverage.test.ts",
  "tests/verify/baseline-waiver.test.ts",
  delivery,
  "tests/ledger/handoff-release.test.ts",
];
const defaultWorkers = Math.min(8, availableParallelism());
const waitMs = 8_000;

type Start = {
  file: string;
  shard: number;
  shards: number;
  pid: number;
  descendant: number | null;
};

async function waitFor(predicate: () => boolean, description: string) {
  const deadline = performance.now() + waitMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("Timed out waiting for " + description);
    await Bun.sleep(20);
  }
}

function processInfo(pid: number) {
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "ppid=", "-o", "stat=", "-o", "command="]);
  const line = result.stdout.toString().trim();
  const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(line);
  return match ? { parent: Number(match[1]), running: !match[2].startsWith("Z"), command: match[3] } : null;
}

function runnerPid(parent: number, child: number) {
  let runner: number | undefined;
  for (let pid = child; pid > 1; ) {
    const info = processInfo(pid);
    if (!info) break;
    if (info.command.endsWith(runnerScript) || info.command.includes(runnerScript + " ")) runner = pid;
    if (pid === parent) return runner;
    pid = info.parent;
  }
}

function killIfRunning(pid: number) {
  if (!processInfo(pid)?.running) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function suiteFixture() {
  const s = sandbox();
  const temporary = join(s.root, "tmp");
  const unrelated = "forge-test-suite-unrelated";
  const eventLog = join(s.root, "started");
  const release = join(s.root, "release-tests");
  mkdirSync(temporary);
  mkdirSync(join(temporary, unrelated));
  writeFileSync(eventLog, "");
  const manifest = JSON.parse(readFileSync(join(kit, "package.json"), "utf8"));
  writeFileSync(
    join(s.work, "package.json"),
    JSON.stringify({
      scripts: { "test:all": manifest.scripts["test:all"], "test:unit": manifest.scripts["test:unit"] },
    }),
  );
  for (const path of [runnerScript, "tests/helpers/git-tool.ts"]) {
    const target = join(s.work, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(kit, path), target);
  }
  // Keep the runner's build invocation and bundle contract while using a tiny delivery test.
  writeFileSync(
    join(s.work, "scripts/build.ts"),
    'await Bun.write(process.argv[2] + "/cli.js", "export {};");\n',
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
    add(file: string, options: { blocked?: boolean; fail?: boolean; descendant?: boolean } = {}) {
      const source = join(s.work, file);
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(
        source,
        `import { test, expect } from "bun:test";
import { appendFileSync, existsSync } from "node:fs";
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
  }) + "\\n");
  try {
    while (${options.blocked === true} && !existsSync(process.env.SUITE_RELEASE)) await Bun.sleep(20);
    expect(${options.fail === true}).toBe(false);
  } finally {
    descendant?.kill();
  }
}, 15_000);
`,
      );
    },
    run(files: string[], workers?: string, script = "test:all") {
      const env = {
        ...s.env,
        TMPDIR: temporary,
        SUITE_EVENT_LOG: eventLog,
        SUITE_RELEASE: release,
        FORGE_TEST_WORKERS: workers,
      };
      const child = Bun.spawn([process.execPath, "run", script, ...files], {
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
        async result() {
          await waitFor(() => finished, "suite exit and output");
          const [code, stdout, stderr] = await result;
          return { code, output: stdout + stderr };
        },
      };
    },
    starts,
    release: () => writeFileSync(release, ""),
    temporaryEntries: () => readdirSync(temporary).sort(),
    unrelated,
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

async function withSuite(run: (suite: ReturnType<typeof suiteFixture>) => Promise<void>) {
  const suite = suiteFixture();
  try {
    await run(suite);
  } finally {
    await suite.cleanup();
  }
}

function summary(output: string) {
  const payload = /^test:all (\{.*\})$/m.exec(output)?.[1];
  expect(payload, output).toBeDefined();
  return JSON.parse(payload!);
}

test("suite runner discovers real long-tail paths and dispatches them before ordinary files", async () => {
  const runner = readFileSync(join(kit, runnerScript), "utf8");
  const list = /\bconst longest = \[([^\]]+)\]/.exec(runner)?.[1];
  expect(list).toBeDefined();
  const longest = list!
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry === "delivery" ? delivery : JSON.parse(entry)));
  expect(longest.length).toBeGreaterThanOrEqual(4);
  expect(longest.length).toBeLessThanOrEqual(6);
  expect(longest).toEqual(measuredLongest.slice(0, longest.length));
  const discovered = [
    ...new Bun.Glob("tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}").scanSync(kit),
  ];
  for (const path of longest) expect(discovered).toContain(path);

  await withSuite(async (suite) => {
    const files = [ordinary[0], ...longest.toReversed()];
    for (const file of [...files, ordinary[1]]) suite.add(file);
    const { code, output } = await suite.run(files, "1").result();
    expect(code, output).toBe(0);
    expect(suite.starts().map(({ file }) => file)).toEqual([...longest, ordinary[0]]);
    expect(summary(output)).toMatchObject({ pass: files.length, fail: 0, workers: 1 });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);

test("suite runner preserves delivery shard arguments and aggregate timing", async () => {
  await withSuite(async (suite) => {
    suite.add(delivery);
    const { code, output } = await suite.run([delivery], "2").result();
    expect(code, output).toBe(0);
    expect(
      suite
        .starts()
        .map(({ shard, shards }) => [shard, shards])
        .sort(),
    ).toEqual([
      [0, 2],
      [1, 2],
    ]);
    expect(output).toMatch(/File tests\/ship\/delivery\.test\.ts \(all shards\) \d+ms/);
    expect(summary(output)).toMatchObject({ pass: 2, fail: 0, workers: 2 });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);

test.each([
  { setting: undefined, workers: defaultWorkers },
  { setting: "1", workers: 1 },
  { setting: "2", workers: 2 },
])(
  "suite runner dispatches at most $workers blocked tests",
  async ({ setting, workers }) => {
    await withSuite(async (suite) => {
      const files = Array.from({ length: workers + 1 }, (_, index) => `tests/fixture/file-${index}.test.ts`);
      for (const file of files) suite.add(file, { blocked: true });
      const run = suite.run(files, setting);
      await waitFor(() => suite.starts().length >= workers, "blocked test workers");
      await Bun.sleep(150);
      const firstWave = suite.starts();
      expect(firstWave).toHaveLength(workers);
      expect(firstWave.every(({ pid }) => processInfo(pid)?.running)).toBe(true);
      suite.release();
      const { code, output } = await run.result();
      expect(code, output).toBe(0);
      expect(suite.starts()).toHaveLength(files.length);
      expect(summary(output)).toMatchObject({ pass: files.length, fail: 0, workers });
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test.each([
  { setting: "0", workers: defaultWorkers },
  { setting: "-2", workers: defaultWorkers },
  { setting: "2.5", workers: defaultWorkers },
  { setting: "invalid", workers: defaultWorkers },
  { setting: "999999999999999999999", workers: 32 },
])(
  "suite runner bounds worker override $setting",
  async ({ setting, workers }) => {
    await withSuite(async (suite) => {
      suite.add(ordinary[0]);
      const { code, output } = await suite.run([ordinary[0]], setting).result();
      expect(code, output).toBe(0);
      expect(summary(output)).toMatchObject({ pass: 1, fail: 0, workers });
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test.each([
  { fail: false, code: 0 },
  { fail: true, code: 1 },
])(
  "test:unit forwards selected paths and preserves exit code $code",
  async ({ fail, code }) => {
    await withSuite(async (suite) => {
      suite.add(ordinary[0], { fail: !fail });
      suite.add(ordinary[1], { fail });
      const result = await suite.run([ordinary[1]], "1", "test:unit").result();
      expect(result.code, result.output).toBe(code);
      expect(suite.starts().map(({ file }) => file)).toEqual([ordinary[1]]);
      expect(summary(result.output)).toMatchObject({ pass: 1 - code, fail: code, workers: 1 });
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);

test.each(["SIGTERM", "SIGINT"] as const)(
  "suite runner clears live process trees and its directory on %s",
  async (signal) => {
    await withSuite(async (suite) => {
      for (const file of ordinary) suite.add(file, { blocked: true, descendant: true });
      const run = suite.run(ordinary, "2");
      await waitFor(() => suite.starts().length >= 2, "active test processes");
      const active = suite.starts();
      expect(active.map(({ file }) => file).sort()).toEqual(ordinary.slice(0, 2));
      expect(suite.temporaryEntries()).toHaveLength(2);
      const pids = active.flatMap(({ pid, descendant }) => [pid, descendant!]);
      for (const pid of pids) expect(processInfo(pid)?.running).toBe(true);

      const runner = runnerPid(run.child.pid, active[0].pid);
      expect(runner).toBeDefined();
      process.kill(runner!, signal);
      const { code, output } = await run.result();
      expect(code, output).not.toBe(0);
      expect(output).not.toMatch(/^test:all .*"fail":0/m);
      expect(suite.starts()).toEqual(active);
      for (const pid of pids) expect(processInfo(pid)?.running ?? false).toBe(false);
      expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
    });
  },
  15_000,
);
