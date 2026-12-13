import type { Page, Route } from "playwright-core";
import type {
  ChangedFile,
  ChangeList,
  ChangeMode,
  CostReport,
  CostUsage,
  FileDiff,
  InstanceCost,
  Rework,
  TaskCost,
} from "../../ui/src/contracts";
import { archiveTask, primaryTask } from "./browser-content";

export const instanceApi = "/api/instances/alpha";
export const taskApi = `${instanceApi}/tasks/${primaryTask}`;
export const costHref = "/w/alpha/cost";
export const marker = "<x-m3-fixture>";
export const sameFile = "same.txt";
export const lockedFile = "z-suite/check.ts";
export const binaryFile = "binary.bin";
export const largeFile = "large.txt";
export const literalFile = `${marker}.txt`;
export const commit = "c".repeat(40);
export const branchReason = "挂载分支与任务绑定分支不一致。";
export const missingPrice = "Model price is unavailable for this fixture.";
const absent = "This fixture has no rolled-up denominator.";

function file(path: string, overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    status: "M",
    old_path: null,
    added: 2,
    deleted: 1,
    binary: false,
    locked_test: false,
    restricted_path: false,
    ...overrides,
  };
}

const files = [
  file(sameFile),
  file(lockedFile, { old_path: "old-test.ts", status: "R", locked_test: true }),
  file(binaryFile, { status: "A", added: null, deleted: null, binary: true }),
  file(largeFile, { restricted_path: true }),
  file(literalFile),
];

function selection(query: URLSearchParams, working: boolean): NonNullable<ChangeList["selected"]> {
  const repo = query.get("repo") ?? ".";
  const mode = (query.get("mode") ?? "range") as ChangeMode;
  return {
    repo,
    mode,
    branch: repo === "." ? "feature/root" : "feature/other",
    base_sha: "a".repeat(40),
    head_sha: "b".repeat(40),
    commit: query.get("commit"),
    working_available: working,
    working_unavailable_reason: working ? null : branchReason,
  };
}

function usage(input: number, cached: number, output: number): CostUsage {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    uncached_input_tokens: input - cached,
    cache_write_input_tokens: null,
    output_tokens: output,
    reasoning_output_tokens: null,
    total_tokens: input + output,
    cache_hit_rate: cached / input,
  };
}

const small = usage(800, 200, 200);
const medium = usage(1600, 800, 400);
const unknown: CostUsage = {
  input_tokens: null,
  cached_input_tokens: null,
  uncached_input_tokens: null,
  cache_write_input_tokens: null,
  output_tokens: null,
  reasoning_output_tokens: null,
  total_tokens: null,
  cache_hit_rate: null,
};
const rework: Rework = {
  review_records: 11,
  review_rounds: 3,
  review_blocked: 1,
  review_incomplete: 2,
  verify_failures: 3,
  test_failures: 4,
  lint_failures: 5,
  build_failures: 6,
  spec_amendments: 7,
};

const archiveRework = {
  review_incomplete: 2,
  verify_failures: 3,
  test_failures: 4,
  lint_failures: 5,
  build_failures: 6,
  spec_amendments: 7,
};

function report(days: string): CostReport {
  const complete = days === "7" || days === "30";
  const summary = days === "7" ? small : medium;
  return {
    usage: days === "all" ? null : summary,
    estimated_cost: days === "7" ? 0.0123 : days === "30" ? 0.0456 : null,
    coverage: {
      matched_tasks: days === "7" ? 1 : days === "30" ? 3 : 5,
      readable_summaries: days === "7" ? 1 : days === "30" ? 2 : 3,
      missing_summaries: days === "7" ? 0 : days === "30" ? 1 : 2,
      damaged_summaries: 0,
      partial_summaries: 0,
      unknown_creation_time: 0,
      no_rollout_summaries: 0,
    },
    by_role: { executor: days === "7" ? usage(400, 100, 100) : usage(400, 200, 100), unknown },
    by_stage: { verify: summary },
    by_model: { [`${marker} model`]: summary },
    since_at: days === "all" ? null : "2026-01-01T00:00:00.000Z",
    warnings: complete ? [] : [days === "all" ? absent : missingPrice],
  };
}

function instanceCost(days: string): InstanceCost {
  return {
    ...report(days),
    days: days === "all" ? days : Number(days),
    rework_top: [
      { task_id: primaryTask, score: 28, rework },
      { task_id: archiveTask, score: 14, rework },
    ],
  };
}

function taskCost(task: string): TaskCost {
  return {
    ...report(task === primaryTask ? "7" : "90"),
    since_at: null,
    task_id: task,
    rework: task === primaryTask ? rework : { review_rounds: null, review_blocked: 0, ...archiveRework },
    shared_session: task === primaryTask,
    overlapping_tasks: task === primaryTask ? [archiveTask] : [],
  };
}

/** Gate one intercepted HTTP response and expose when Chrome has issued the request. */
export function deferredResponse() {
  const arrival = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  return { arrival, release, done };
}

/** Serve deterministic change and cost snapshots while leaving navigation and SSE on the real service. */
export async function installM3Data(page: Page, origin: string) {
  const overview = await page.request.get(origin + instanceApi + "/overview");
  const binding = overview.headers()["x-forge-binding"];
  const headers = binding ? { "x-forge-binding": binding } : undefined;
  const state = {
    working: true,
    generation: "first",
    delayedList: undefined as ReturnType<typeof deferredResponse> | undefined,
    delayedDiff: undefined as ReturnType<typeof deferredResponse> | undefined,
    failDiff: false,
    unavailableDiff: false,
  };
  await page.route(
    /\/api\/instances\/alpha\/(?:tasks\/[^/]+\/)?(?:changes|diff|cost)(?:\?|$)/,
    async (route) => {
      const url = new URL(route.request().url());
      const endpoint = url.pathname.split("/").at(-1);
      const query = url.searchParams;
      if (endpoint === "cost") {
        const task = url.pathname.split("/").at(-2)!;
        return route.fulfill({
          headers,
          json: task === "alpha" ? instanceCost(query.get("days") ?? "30") : taskCost(task),
        });
      }
      if (endpoint === "changes") {
        const chosen = selection(query, state.working);
        const delayed = state.delayedList;
        state.delayedList = undefined;
        const selectedFiles = delayed
          ? [file("obsolete-list.txt")]
          : chosen.mode === "working"
            ? [file(sameFile), file(`work-${state.generation}.txt`)]
            : chosen.mode === "commit"
              ? [file(sameFile), file("commit-only.txt")]
              : chosen.repo === "."
                ? files
                : [file(sameFile), file("other-only.txt")];
        const list: ChangeList = {
          task_id: primaryTask,
          available: true,
          selected: chosen,
          repos: [
            { repo: ".", branch: "feature/root" },
            { repo: "other", branch: "feature/other" },
          ],
          commits: [{ sha: commit, title: `${marker} commit` }],
          files: selectedFiles,
          totals: {
            files: selectedFiles.length,
            added: selectedFiles.reduce((sum, item) => sum + (item.added ?? 0), 0),
            deleted: selectedFiles.reduce((sum, item) => sum + (item.deleted ?? 0), 0),
          },
          warnings: [],
        };
        return serve(route, list, headers, delayed);
      }
      if (state.failDiff) {
        state.failDiff = false;
        return route.fulfill({ status: 503, json: { error: { message: "Fixture diff unavailable" } } });
      }
      const delayed = state.delayedDiff;
      state.delayedDiff = undefined;
      const chosen = selection(query, state.working);
      const path = query.get("path")!;
      const selectedFile = files.find((item) => item.path === path) ?? file(path);
      const truncated = path === largeFile;
      const available = !state.unavailableDiff;
      const text = delayed
        ? "obsolete patch text"
        : chosen.mode === "working"
          ? `working ${state.generation} patch`
          : `${chosen.repo} ${chosen.mode} ${path === sameFile && chosen.repo === "." ? marker : "fixture"} patch`;
      const diff: FileDiff = {
        ...chosen,
        ...selectedFile,
        available,
        truncated,
        warnings: !available
          ? ["Fixture comparison unavailable."]
          : truncated
            ? ["Fixture patch limit reached."]
            : [],
        hunks:
          !available || selectedFile.binary || truncated
            ? []
            : [
                {
                  old_start: 7,
                  old_count: 2,
                  new_start: 10,
                  new_count: 3,
                  lines: [
                    { type: "context", old_line: 7, new_line: 10, text: "  unchanged" },
                    { type: "delete", old_line: 8, new_line: null, text: "  old line" },
                    { type: "add", old_line: null, new_line: 11, text },
                    { type: "add", old_line: null, new_line: 12, text: "  extra line" },
                  ],
                },
              ],
      };
      return serve(route, diff, headers, delayed);
    },
  );
  return state;
}

async function serve(
  route: Route,
  json: ChangeList | FileDiff,
  headers: Record<string, string> | undefined,
  delayed?: ReturnType<typeof deferredResponse>,
) {
  if (!delayed) return route.fulfill({ json, headers });
  delayed.arrival.resolve();
  await delayed.release.promise;
  try {
    await route.fulfill({ json, headers });
  } finally {
    delayed.done.resolve();
  }
}
