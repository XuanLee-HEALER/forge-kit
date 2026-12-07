import { chmodSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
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
// Measured with test:all. Give each long file one launch before additional delivery shards.
const longest = [
  "tests/verify/failure-fingerprint-waiver.test.ts",
  "tests/verify/configuration-and-evidence.test.ts",
  "tests/ledger/review-coverage.test.ts",
  "tests/verify/baseline-waiver.test.ts",
  delivery,
  "tests/handoff-release.test.ts",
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

const groups = new Set<number>();
let interruption: Promise<void> | undefined;
function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
      process.stderr.write(`Cannot send ${signal} to test process group ${pid}: ${String(error)}\n`);
  }
}

function interrupt(signal: "SIGTERM" | "SIGINT") {
  if (interruption) return;
  process.exitCode = signal === "SIGTERM" ? 143 : 130;
  const stopped = [...groups];
  for (const pid of stopped) signalGroup(pid, "SIGTERM");
  // Keep these groups through the grace period even if their original child exits first.
  interruption = (stopped.length ? Bun.sleep(500) : Promise.resolve()).then(() => {
    for (const pid of stopped) signalGroup(pid, "SIGKILL");
  });
}

async function run(argv: string[], env?: NodeJS.ProcessEnv) {
  const child = Bun.spawn(argv, { cwd: root, stdout: "pipe", stderr: "pipe", env, detached: true });
  groups.add(child.pid);
  try {
    return await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
  } finally {
    await child.exited;
    groups.delete(child.pid);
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
  if (jobs.some((job) => job.file === delivery)) {
    const [code, , stderr] = await run([process.execPath, "scripts/build.ts", dist]);
    if (!interruption) {
      if (code !== 0) throw new Error(stderr);
      chmodSync(bundle, 0o444);
    }
  }
  async function worker() {
    for (let job; !interruption && (job = jobs.shift()); ) {
      const { file, shard, shards } = job;
      const start = performance.now();
      if (!fileTimes.has(file)) fileTimes.set(file, { start, end: start });
      const [code, out, err] = await run([process.execPath, "test", "./" + file], {
        ...process.env,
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
  await interruption;
  rmSync(temporary, { recursive: true, force: true });
  process.off("SIGTERM", interrupt);
  process.off("SIGINT", interrupt);
}
