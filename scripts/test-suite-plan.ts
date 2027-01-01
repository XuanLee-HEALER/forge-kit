import { Command, InvalidArgumentError } from "commander";
import { estimatedTestSeconds } from "./test-suite-weights";

export type TestJob = { file: string; shard: number; shards: number };
export type TestPlan = { parallel: TestJob[]; serial: TestJob[] };
export type TestShard = { index: number; total: number };

function validShard({ index, total }: TestShard) {
  return Number.isSafeInteger(index) && Number.isSafeInteger(total) && index >= 1 && index <= total;
}

/** Validate a single one-based shard selection before any fixture preparation or execution. */
export function parseTestArguments(args: readonly string[]) {
  const command = new Command()
    .name("test:all")
    .helpOption(false)
    .argument("[files...]")
    .option("--shard <k/n>", "select one test suite shard", (value: string, previous?: TestShard) => {
      if (previous) throw new InvalidArgumentError("--shard must be supplied only once");
      const match = /^([0-9]+)\/([0-9]+)$/.exec(value);
      if (!match || match[0] !== value)
        throw new InvalidArgumentError("Expected --shard k/n with positive decimal integers");
      const index = Number(match[1]);
      const total = Number(match[2]);
      if (!validShard({ index, total }))
        throw new InvalidArgumentError("Expected --shard with 1 <= k <= n (safe integers)");
      return { index, total };
    })
    .configureOutput({ writeErr: () => {} })
    .exitOverride();
  command.parse([...args], { from: "user" });
  return { files: command.args, shard: command.opts<{ shard?: TestShard }>().shard };
}

/** Report invalid CLI arguments without echoing argument values or the parser stack. */
export function parseTestArgumentsOrExit(args: readonly string[]) {
  try {
    return parseTestArguments(args);
  } catch {
    console.error(
      "Invalid test arguments: expected at most one --shard k/n with 1 <= k <= n (positive safe integers)",
    );
    process.exit(1);
  }
}

const delivery = "tests/ship/delivery.test.ts";
// Measured with test:all. Give each long file one launch before additional delivery shards.
const longest = [
  "tests/verify/failure-fingerprint-waiver.test.ts",
  "tests/verify/configuration-and-evidence.test.ts",
  "tests/ledger/review-coverage.test.ts",
  "tests/verify/baseline-waiver.test.ts",
  delivery,
  "tests/ledger/handoff-release.test.ts",
];

// These files depend on real timer deadlines, filesystem events, SSE, or browser connection timing.
const serialFiles = new Set([
  "tests/guard/default-branch.test.ts",
  // Rex fixtures use short subprocess deadlines sensitive to parallel cold starts.
  "tests/rex/approval-binding.test.ts",
  "tests/rex/ask.test.ts",
  "tests/rex/capability-probe.test.ts",
  "tests/rex/followup-probe.test.ts",
  "tests/rex/installation.test.ts",
  "tests/ship/runbook-waves.test.ts",
  "tests/ui/browser-changes-cost.test.ts",
  "tests/ui/browser-family.test.ts",
  "tests/ui/browser-jump-changes.test.ts",
  "tests/ui/browser-jump-isolation.test.ts",
  "tests/ui/browser-jump-recovery.test.ts",
  "tests/ui/browser-keyboard-shortcuts.test.ts",
  "tests/ui/browser-keyboard.test.ts",
  "tests/ui/browser-polish.test.ts",
  "tests/ui/browser-snapshots.test.ts",
  "tests/ui/browser-task-tree.test.ts",
  "tests/ui/browser-visual.test.ts",
  "tests/ui/browser-workflows.test.ts",
  "tests/ui/browser.test.ts",
  "tests/ui/changes-history-rework.test.ts",
  "tests/ui/changes-recovery.test.ts",
  "tests/ui/changes.test.ts",
  "tests/ui/closed-gate-browser.test.ts",
  "tests/ui/history-http.test.ts",
  "tests/ui/large-audit-refresh.test.ts",
  "tests/ui/markdown-links.test.ts",
  "tests/ui/observatory-boundaries.test.ts",
  "tests/ui/observatory-limits.test.ts",
  "tests/ui/phase-checkpoint-browser.test.ts",
  "tests/ui/relationships-http.test.ts",
  "tests/ui/session-http.test.ts",
  "tests/ui/session-sse.test.ts",
  "tests/ui/sse-updates.test.ts",
  "tests/ui/workflow-waiver-browser.test.ts",
]);

function rank(job: TestJob) {
  const index = longest.indexOf(job.file);
  if (index >= 0 && job.shard === 0) return index;
  return longest.length + (job.file === delivery ? 0 : 1);
}

/** Assign heavy jobs first to the least loaded shard with room. Account for work in the other phase. */
function assignPhase(jobs: TestJob[], total: number, workers: number, priorSeconds: readonly number[] = []) {
  const count = Math.min(total, jobs.length + priorSeconds.length);
  const minimum = Math.floor(jobs.length / total);
  const extra = jobs.length % total;
  const buckets = Array.from({ length: count }, (_, i) => ({
    remaining: minimum,
    seconds: priorSeconds[i] ?? 0,
    jobs: new Set<TestJob>(),
  }));
  // Reserve the remainder for the lightest shards from the preceding phase.
  const lightest = buckets.toSorted((a, b) => a.seconds - b.seconds);
  for (const bucket of lightest.slice(0, extra)) bucket.remaining++;
  const ordered = jobs.toSorted((a, b) => estimatedTestSeconds(b) - estimatedTestSeconds(a));
  for (const job of ordered) {
    const bucket = buckets.reduce((lightest, candidate) =>
      candidate.remaining && (!lightest.remaining || candidate.seconds < lightest.seconds)
        ? candidate
        : lightest,
    );
    bucket.jobs.add(job);
    bucket.seconds += estimatedTestSeconds(job) / workers;
    bucket.remaining--;
  }
  return buckets;
}

/** Plan jobs from discovered paths and normalized arguments. Reject unknown paths before preparing fixtures. */
export function planTestJobs(
  files: Iterable<string>,
  selected: readonly string[],
  workers: number,
  shard?: TestShard,
): TestPlan {
  if (shard && !validShard(shard)) throw new Error("Expected --shard with 1 <= k <= n (safe integers)");
  const discovered = new Set(files);
  const requested = new Set(selected);
  if (!discovered.size || [...requested].some((file) => !discovered.has(file)))
    throw new Error("Unknown test file");

  const parallel: TestJob[] = [];
  const serial: TestJob[] = [];
  for (const file of [...discovered].sort()) {
    if (requested.size && !requested.has(file)) continue;
    const shards = file === delivery ? workers : 1;
    const phase = serialFiles.has(file) ? serial : parallel;
    for (let shard = 0; shard < shards; shard++) phase.push({ file, shard, shards });
  }
  parallel.sort((a, b) => rank(a) - rank(b));
  if (!shard || shard.total === 1) return { parallel, serial };
  const { index, total } = shard;
  const serialBuckets = assignPhase(serial, total, 1);
  const parallelBuckets = assignPhase(
    parallel,
    total,
    workers,
    serialBuckets.map((bucket) => bucket.seconds),
  );
  return {
    parallel: parallel.filter((job) => parallelBuckets[index - 1]?.jobs.has(job)),
    serial: serial.filter((job) => serialBuckets[index - 1]?.jobs.has(job)),
  };
}
