import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { developerGit } from "../tests/helpers/git-tool";

const root = resolve(import.meta.dir, "..");
const started = performance.now();
const workerOverride = process.env.FORGE_TEST_WORKERS ?? "";
const workers =
  /^\d+$/.test(workerOverride) && Number(workerOverride) > 0
    ? Math.min(32, Number(workerOverride))
    : Math.min(8, availableParallelism());
const delivery = "tests/ship/delivery.test.ts";
const ledgerParent = "tests/upgrade/ledger-parent.test.ts";
// Measured with test:all. Give each long file one launch before additional delivery shards.
const longest = [
  "tests/verify/failure-fingerprint-waiver.test.ts",
  "tests/verify/configuration-and-evidence.test.ts",
  "tests/ledger/review-coverage.test.ts",
  "tests/verify/baseline-waiver.test.ts",
  delivery,
  "tests/ledger/handoff-release.test.ts",
];
const selected = process.argv.slice(2).map((path) => relative(root, resolve(path)));
const jobs: { file: string; shard: number; shards: number }[] = [];
const files = new Bun.Glob("tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}").scanSync(
  root,
);
for (const file of [...files].sort()) {
  if (selected.length && !selected.includes(file)) continue;
  const shards = file === delivery ? workers : 1;
  for (let shard = 0; shard < shards; shard++) jobs.push({ file, shard, shards });
}
if (!jobs.length || selected.some((path) => !jobs.some((job) => job.file === path)))
  throw new Error("Unknown test file");
function rank(job: (typeof jobs)[number]) {
  const index = longest.indexOf(job.file);
  if (index >= 0 && job.shard === 0) return index;
  return longest.length + (job.file === delivery ? 0 : 1);
}
jobs.sort((a, b) => rank(a) - rank(b));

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

async function run(argv: string[], env?: NodeJS.ProcessEnv) {
  const child = Bun.spawn(argv, { cwd: root, stdout: "pipe", stderr: "pipe", env, detached: true });
  active.add(child);
  try {
    return await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
  } finally {
    await child.exited;
    active.delete(child);
  }
}

const temporary = mkdtempSync(join(tmpdir(), "forge-test-suite-"));
process.on("SIGTERM", interrupt);
process.on("SIGINT", interrupt);
const dist = join(temporary, "dist");
const bundle = join(dist, "cli.js");
const totals = { pass: 0, fail: 0, skip: 0 };
const fileTimes = new Map<string, { start: number; end: number }>();
let failed = false;
try {
  let path = process.env.PATH;
  if (developerGit && Bun.which("git") === "/usr/bin/git") {
    symlinkSync(developerGit, join(temporary, "git"));
    path = temporary + ":" + path;
  }
  const fixtureCache = process.env.FORGE_FIXTURE_BUN_CACHE;
  let testCache: string | undefined;
  // The optional fixture supplies offline dependencies for installs under an isolated HOME.
  // Its PAX tar contains the sorted union of Bun cache packages installed from current and
  // historical locks, with sorted entries, zero timestamps and owners, and normalized modes.
  if (fixtureCache !== undefined) {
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
      const [code, , stderr] = await run(["tar", "-xf", archive, "-C", testCache]);
      if (!interruption && code !== 0) throw new Error("Cannot extract FORGE_FIXTURE_BUN_CACHE: " + stderr);
    }
  }
  const v6Archive = process.env.FORGE_V6_TEST_ARCHIVE;
  let writableV6Archive: string | undefined;
  if (!interruption && v6Archive !== undefined && jobs.some((job) => job.file === ledgerParent)) {
    if (!lstatSync(v6Archive).isFile()) throw new Error("FORGE_V6_TEST_ARCHIVE must point to a regular file");
    // C06 modifies its own copy. copyFileSync preserves the source mode, so supply a writable fixture.
    writableV6Archive = join(temporary, "v6.tar");
    copyFileSync(v6Archive, writableV6Archive);
    chmodSync(writableV6Archive, 0o600);
  }
  if (!interruption && jobs.some((job) => job.file === delivery)) {
    const [code, , stderr] = await run([process.execPath, "scripts/build.ts", dist]);
    if (!interruption) {
      if (code !== 0) throw new Error(stderr);
      chmodSync(bundle, 0o444);
    }
  }
  async function worker() {
    for (let job: (typeof jobs)[number] | undefined; !interruption && (job = jobs.shift()); ) {
      const { file, shard, shards } = job;
      const start = performance.now();
      if (!fileTimes.has(file)) fileTimes.set(file, { start, end: start });
      const [code, out, err] = await run([process.execPath, "test", "./" + file], {
        ...process.env,
        ...(testCache ? { FORGE_TEST_HISTORICAL_BUN_CACHE: testCache } : {}),
        ...(testCache && file.startsWith("tests/upgrade/") ? { BUN_INSTALL_CACHE_DIR: testCache } : {}),
        ...(writableV6Archive && file === ledgerParent ? { FORGE_V6_TEST_ARCHIVE: writableV6Archive } : {}),
        PATH: path,
        FORCE_COLOR: "0",
        FORGE_DELIVERY_SHARD: String(shard),
        FORGE_DELIVERY_SHARDS: String(shards),
        FORGE_TEST_CLI_BUNDLE: bundle,
      });
      if (interruption) break;
      const output = out + err;
      fileTimes.get(file)!.end = performance.now();
      process.stdout.write(output);
      for (const key of ["pass", "fail", "skip"] as const) {
        const count = new RegExp("^\\s*(\\d+) " + key + "$", "m").exec(output);
        totals[key] += Number(count?.[1] ?? 0);
      }
      if (code !== 0) failed = true;
      const group = shards > 1 ? " shard " + (shard + 1) + "/" + shards : "";
      console.log(
        "File " + file + group + " " + Math.round(performance.now() - start) + "ms (exit " + code + ")",
      );
    }
  }
  const completed = await Promise.allSettled(Array.from({ length: workers }, worker));
  if (!interruption) {
    for (const result of completed) if (result.status === "rejected") throw result.reason;
    if (fileTimes.has(delivery)) {
      const { start, end } = fileTimes.get(delivery)!;
      console.log("File " + delivery + " (all shards) " + Math.round(end - start) + "ms");
    }
    console.log(
      "test:all " + JSON.stringify({ ...totals, wall_ms: Math.round(performance.now() - started), workers }),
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
