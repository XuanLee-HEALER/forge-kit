import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { developerGit } from "../tests/helpers/git-tool";
import { isolateAccount, mockUnavailableRex, preserveTestDependencies } from "./test-environment";
import { parseTestArgumentsOrExit, planTestJobs, type TestJob } from "./test-suite-plan";
import { runTestPhases, testWorkerCount } from "./test-suite-scheduling";

const root = resolve(import.meta.dir, "..");
const started = performance.now();
const parallelism = availableParallelism();
const workers = testWorkerCount(parallelism, loadavg()[0], process.env.FORGE_TEST_WORKERS);
const delivery = "tests/ship/delivery.test.ts";
const ledgerParent = "tests/upgrade/ledger-parent.test.ts";
const arguments_ = parseTestArgumentsOrExit(process.argv.slice(2));
const selected = arguments_.files.map((path) => relative(root, resolve(path)));
const files = new Bun.Glob("tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}").scanSync(
  root,
);
// Independent shard invocations must use the same job identities and buckets even as load changes.
const planningWorkers = testWorkerCount(parallelism, 0, process.env.FORGE_TEST_WORKERS);
const plan = planTestJobs(files, selected, planningWorkers, arguments_.shard);

/** Check fixture requirements across both stages before launching any test. */
function hasJob(file: string) {
  return plan.parallel.some((job) => job.file === file) || plan.serial.some((job) => job.file === file);
}

type TestProcess = { pid: number; parent: number; group: number; started: string };
const active = new Set<Bun.Subprocess>();
let interruption: Promise<void> | undefined;

function testProcessTree(roots: Set<number>, previous: Map<number, TestProcess>) {
  const snapshot = spawnSync("/bin/ps", ["-Ao", "pid=,ppid=,pgid=,stat=,lstart="], {
    encoding: "utf8",
    timeout: 1_000,
    env: { LC_ALL: "C" },
  });
  const tree = new Map<number, TestProcess>();
  if (snapshot.status !== 0) {
    process.stderr.write("Cannot inspect test process tree\n");
    return tree;
  }

  const processes: TestProcess[] = [];
  for (const row of snapshot.stdout.trim().split("\n")) {
    const [pid, parent, group, status, ...started] = row.trim().split(/\s+/);
    if (!started.length || status.startsWith("Z")) continue;
    const member = {
      pid: Number(pid),
      parent: Number(parent),
      group: Number(group),
      started: started.join(" "),
    };
    processes.push(member);
    if (
      (roots.has(member.pid) && member.parent === process.pid) ||
      previous.get(member.pid)?.started === member.started
    )
      tree.set(member.pid, member);
  }

  // A verified member also identifies its live group if its parent has already exited.
  const visitedGroups = new Set<number>();
  for (const member of tree.values()) {
    const scanGroup = member.group > 0 && !visitedGroups.has(member.group);
    visitedGroups.add(member.group);
    for (const candidate of processes) {
      if (candidate.parent === member.pid || (scanGroup && candidate.group === member.group))
        tree.set(candidate.pid, candidate);
    }
  }
  return tree;
}

function signalProcess(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
      process.stderr.write(`Cannot send ${signal} to test process ${pid}: ${String(error)}\n`);
  }
}

async function stopTests(children: Bun.Subprocess[]) {
  const roots = new Set(children.map((child) => child.pid));
  const original = testProcessTree(roots, new Map());
  for (const pid of [...original.keys()].reverse()) signalProcess(pid, "SIGTERM");
  for (const child of children) {
    if (!original.has(child.pid)) child.kill("SIGTERM");
  }
  await Bun.sleep(500);
  const remaining = testProcessTree(roots, original);
  for (const pid of [...remaining.keys()].reverse()) signalProcess(pid, "SIGKILL");
  for (const child of children) {
    if (!remaining.has(child.pid)) child.kill("SIGKILL");
  }
}

function interrupt(signal: "SIGTERM" | "SIGINT") {
  if (interruption) return;
  process.exitCode = signal === "SIGTERM" ? 143 : 130;
  interruption = active.size ? stopTests([...active]) : Promise.resolve();
}

/** Keep a process registered until its exit and both output streams have settled. */
async function run(argv: string[], env?: NodeJS.ProcessEnv) {
  const child = Bun.spawn(argv, { cwd: root, stdout: "pipe", stderr: "pipe", env, detached: true });
  active.add(child);
  try {
    const [exited, stdout, stderr] = await Promise.allSettled([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exited.status === "rejected") throw exited.reason;
    if (stdout.status === "rejected") throw stdout.reason;
    if (stderr.status === "rejected") throw stderr.reason;
    return [exited.value, stdout.value, stderr.value, child.signalCode !== null] as const;
  } finally {
    active.delete(child);
  }
}

const temporary = mkdtempSync(join(tmpdir(), "forge-test-suite-"));
process.on("SIGTERM", interrupt);
process.on("SIGINT", interrupt);
const dist = join(temporary, "dist");
const bundle = join(dist, "cli.js");
type JobResult = { code: number; counts: { pass: number; fail: number; skip: number }; signaled: boolean };
const results = new Map<string, JobResult[]>();
const flakyRecovered: string[] = [];
const fileTimes = new Map<string, { start: number; end: number }>();
try {
  const home = join(temporary, "home");
  mkdirSync(home);
  mockUnavailableRex(temporary);
  const testEnv = { ...process.env };
  const fixtureCache = process.env.FORGE_FIXTURE_BUN_CACHE;
  preserveTestDependencies(testEnv, temporary, fixtureCache !== undefined);
  isolateAccount(testEnv, home);
  testEnv.PATH = [temporary, testEnv.PATH].filter(Boolean).join(":");
  if (developerGit && Bun.which("git") === "/usr/bin/git") {
    symlinkSync(developerGit, join(temporary, "git"));
  }
  let testCache: string | undefined;
  // The optional fixture supplies offline dependencies for installs under an isolated HOME.
  // Its PAX tar contains the sorted union of Bun cache packages installed from current and
  // historical locks, with sorted entries, zero timestamps and owners, and normalized modes.
  if (fixtureCache !== undefined && (plan.parallel.length || plan.serial.length)) {
    if (!lstatSync(fixtureCache).isFile())
      throw new Error("FORGE_FIXTURE_BUN_CACHE must point to a regular file");
    const archive = join(temporary, "deps.tar");
    copyFileSync(fixtureCache, archive);
    // Check the private copy before extracting the pinned archive of current and historical dependencies.
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(archive).stream()) hash.update(chunk);
    if (hash.digest("hex") !== "7dd084fd7f4130c7c69bf37a9eed31ee90c927d4a4b2a3e3f237e14fe4fe155d")
      throw new Error("FORGE_FIXTURE_BUN_CACHE SHA-256 mismatch");
    if (!interruption) {
      testCache = join(temporary, "bun-cache");
      mkdirSync(testCache);
      const [code, , stderr] = await run(["tar", "-xf", archive, "-C", testCache], testEnv);
      if (!interruption && code !== 0) throw new Error("Cannot extract FORGE_FIXTURE_BUN_CACHE: " + stderr);
    }
  }
  const v6Archive = process.env.FORGE_V6_TEST_ARCHIVE;
  let writableV6Archive: string | undefined;
  if (!interruption && v6Archive !== undefined && hasJob(ledgerParent)) {
    if (!lstatSync(v6Archive).isFile()) throw new Error("FORGE_V6_TEST_ARCHIVE must point to a regular file");
    // C06 modifies its own copy. copyFileSync preserves the source mode, so supply a writable fixture.
    writableV6Archive = join(temporary, "v6.tar");
    copyFileSync(v6Archive, writableV6Archive);
    chmodSync(writableV6Archive, 0o600);
  }
  if (!interruption && hasJob(delivery)) {
    const [code, , stderr] = await run([process.execPath, "scripts/build.ts", dist], testEnv);
    if (!interruption) {
      if (code !== 0) throw new Error(stderr);
      chmodSync(bundle, 0o444);
    }
  }
  async function runJob({ file, shard, shards }: TestJob) {
    const start = performance.now();
    if (!fileTimes.has(file)) fileTimes.set(file, { start, end: start });
    const [code, out, err, signaled] = await run([process.execPath, "test", "./" + file], {
      ...testEnv,
      ...(testCache ? { FORGE_TEST_HISTORICAL_BUN_CACHE: testCache } : {}),
      ...(testCache && file.startsWith("tests/upgrade/") ? { BUN_INSTALL_CACHE_DIR: testCache } : {}),
      ...(writableV6Archive && file === ledgerParent ? { FORGE_V6_TEST_ARCHIVE: writableV6Archive } : {}),
      FORCE_COLOR: "0",
      FORGE_DELIVERY_SHARD: String(shard),
      FORGE_DELIVERY_SHARDS: String(shards),
      FORGE_TEST_CLI_BUNDLE: bundle,
    });
    if (interruption) return;
    const output = out + err;
    fileTimes.get(file)!.end = performance.now();
    process.stdout.write(output);
    const counts = { pass: 0, fail: 0, skip: 0 };
    for (const key of ["pass", "fail", "skip"] as const) {
      const count = new RegExp("^\\s*(\\d+) " + key + "$", "m").exec(output);
      counts[key] = Number(count?.[1] ?? 0);
    }
    const jobs = results.get(file) ?? [];
    jobs.push({ code, counts, signaled });
    results.set(file, jobs);
    const group = shards > 1 ? " shard " + (shard + 1) + "/" + shards : "";
    console.log(
      "File " + file + group + " " + Math.round(performance.now() - start) + "ms (exit " + code + ")",
    );
  }
  await runTestPhases(plan, workers, runJob, () => interruption !== undefined);
  const failedFiles = [...results]
    .filter(([, jobs]) => jobs.some((job) => job.code !== 0 || job.signaled))
    .map(([file]) => file)
    .sort();
  if (
    !interruption &&
    failedFiles.length >= 1 &&
    failedFiles.length <= 3 &&
    process.env.FORGE_TEST_FLAKY_RETRIES !== "0" &&
    ![...results.values()].some((jobs) => jobs.some((job) => job.signaled))
  ) {
    for (const file of failedFiles) {
      if (interruption) break;
      console.log("Retrying failed test file " + file);
      results.delete(file);
      await runJob({ file, shard: 0, shards: 1 });
      const retried = results.get(file);
      if (interruption || retried?.some((job) => job.signaled)) break;
      if (retried?.every((job) => job.code === 0)) flakyRecovered.push(file);
    }
  }
  if (!interruption) {
    if (fileTimes.has(delivery)) {
      const { start, end } = fileTimes.get(delivery)!;
      console.log("File " + delivery + " (all shards) " + Math.round(end - start) + "ms");
    }
    const totals = { pass: 0, fail: 0, skip: 0 };
    let failed = false;
    for (const jobs of results.values()) {
      for (const { code, counts, signaled } of jobs) {
        for (const key of ["pass", "fail", "skip"] as const) totals[key] += counts[key];
        if (code !== 0 || signaled) failed = true;
      }
    }
    console.log(
      "test:all " +
        JSON.stringify({
          ...totals,
          wall_ms: Math.round(performance.now() - started),
          workers,
          flaky_recovered: flakyRecovered,
        }),
    );
    if (failed) process.exitCode = 1;
  }
} finally {
  try {
    await interruption;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
  }
}
