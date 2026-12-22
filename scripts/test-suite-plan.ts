export type TestJob = { file: string; shard: number; shards: number };
export type TestPlan = { parallel: TestJob[]; serial: TestJob[] };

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
  "tests/ui/changes-recovery.test.ts",
  "tests/ui/changes.test.ts",
  "tests/ui/history-http.test.ts",
  "tests/ui/observatory-boundaries.test.ts",
  "tests/ui/observatory-limits.test.ts",
  "tests/ui/relationships-http.test.ts",
  "tests/ui/session-http.test.ts",
  "tests/ui/session-sse.test.ts",
  "tests/ui/sse-updates.test.ts",
]);

function rank(job: TestJob) {
  const index = longest.indexOf(job.file);
  if (index >= 0 && job.shard === 0) return index;
  return longest.length + (job.file === delivery ? 0 : 1);
}

/** Plan jobs from discovered paths and normalized arguments. Reject unknown paths before preparing fixtures. */
export function planTestJobs(
  files: Iterable<string>,
  selected: readonly string[],
  workers: number,
): TestPlan {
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
  return { parallel, serial };
}
