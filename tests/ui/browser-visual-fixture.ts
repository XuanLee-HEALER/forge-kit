import { currentVersion } from "../helpers/current-version";
import type { Page } from "playwright-core";
import type {
  ChangedFile,
  ChangeList,
  CostUsage,
  FileDiff,
  Instance,
  InstanceCost,
  Rework,
  TaskCost,
} from "../../ui/src/contracts";
import type { ArchivedData, HomeData, Nodes, WorkspaceData } from "../../ui/src/telemetry/types";
import type { WorkflowData } from "../../ui/src/pipeline/types";
import { archiveTask, primaryTask } from "./browser-content";
import { gatesTask, gatesTitle } from "./browser-gate-fixture";
import { terminalFields, treeEvidence } from "./browser-tree-fixture";

export const visualApi = "/api/instances";
export const workspaceApi = visualApi + "/alpha/workspace";
export const visualTaskApi = visualApi + "/alpha/tasks/" + primaryTask;
export const patchFiles = [
  "src/reader.ts",
  "src/formatObservatoryReadingsForIndependentVisualAccessibilityAcceptance.ts",
];
export const visualTitle = "校准观测台门禁与成本视图";
export const endMarker = "PATCH_END_FIXTURE";
export const visualArchiveTitle = "归档家族布局";
export const visualTreeChildren = {
  active: "visual-tree-working-child",
  ended: "visual-tree-closed-child",
  archived: "visual-tree-archived-child",
};
export const stageTitles = ["Spec", "Phase", "Review", "Verify", "Ship"];
export const stageLabels = ["pass", "warning", "fail", "in_progress", "unknown"];
const nodes: Nodes = {
  spec: "pass",
  phase: "warning",
  review: "fail",
  verify: "in_progress",
  ship: "unknown",
};

function safeInstance(instance: Instance): Instance {
  return { ...instance, root: "/fixtures/workbenches/" + instance.id, kit_version: currentVersion };
}

const selection: NonNullable<ChangeList["selected"]> = {
  repo: ".",
  mode: "range",
  branch: "feature/precision-ui",
  base_sha: "a".repeat(40),
  head_sha: "b".repeat(40),
  commit: null,
  working_available: false,
  working_unavailable_reason: null,
};
const files: ChangedFile[] = patchFiles.map((path) => ({
  path,
  status: "M",
  old_path: null,
  added: 2,
  deleted: 1,
  binary: false,
  locked_test: false,
  restricted_path: false,
}));

function usage(total: number, cache: number): CostUsage {
  const input = Math.round(total * 0.8);
  return {
    total_tokens: total,
    input_tokens: input,
    cached_input_tokens: input * cache,
    uncached_input_tokens: input * (1 - cache),
    output_tokens: total - input,
    cache_hit_rate: cache,
    cache_write_input_tokens: null,
    reasoning_output_tokens: null,
  };
}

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

function costReport(task: boolean, days: number): InstanceCost | TaskCost {
  const incomplete = days === 90;
  const total = task ? 1000 : 2000;
  const cache = task ? 0.25 : 0.5;
  const major = usage(total - 50, cache);
  const minor = usage(50, cache);
  const report = {
    usage: usage(total, cache),
    estimated_cost: incomplete ? null : task ? 0.0123 : 0.0456,
    coverage: {
      matched_tasks: task ? 1 : incomplete ? 5 : 3,
      readable_summaries: task ? 1 : incomplete ? 3 : 2,
      missing_summaries: task ? 0 : incomplete ? 2 : 1,
      damaged_summaries: 0,
      partial_summaries: 0,
      unknown_creation_time: 0,
      no_rollout_summaries: 0,
    },
    by_role: { implementer: major, reviewer: minor },
    by_stage: { verify: major, spec: minor },
    by_model: { "reader-a": major, "reader-b": minor },
    since_at: task ? null : "2026-10-06T00:00:00.000Z",
    warnings: incomplete ? ["缺少 reader-b 报价，无法完成估价。"] : [],
  };
  return task
    ? { ...report, task_id: primaryTask, rework }
    : {
        ...report,
        days,
        rework_top: [
          { task_id: primaryTask, score: 28, rework },
          { task_id: archiveTask, score: 14, rework },
        ],
      };
}

/** Supply repeatable edge values while retaining the isolation service, task ledger, and real transcripts. */
export async function visualData(page: Page, origin: string) {
  const state = {
    doctor: "unknown",
    attention: true,
    longTitle: false,
    trees: false,
  };
  await page.route(origin + "/api/home", async (route) => {
    const response = await route.fetch();
    const home: HomeData = await response.json();
    home.instances = home.instances.map((instance) => ({
      ...instance,
      ...safeInstance(instance),
      active_tasks:
        instance.active_tasks?.map((task) =>
          task.task_id === gatesTask
            ? { ...task, title: state.longTitle ? gatesTitle : visualTitle, nodes }
            : task,
        ) ?? null,
    }));
    await route.fulfill({ response, json: home });
  });
  await page.route(/\/api\/instances\/(?:alpha|bravo)\/workspace$/, async (route) => {
    const response = await route.fetch();
    const workspace: WorkspaceData = await response.json();
    workspace.instance = safeInstance(workspace.instance);
    if (workspace.instance.id === "bravo") return route.fulfill({ response, json: workspace });
    workspace.health = { ...workspace.health, status: state.doctor, top_issue: null, issue_count: null };
    workspace.attention = state.attention
      ? [
          {
            id: "review-followup",
            kind: "blocker",
            status: "pending",
            task_id: gatesTask,
            title: "校对视觉验收记录",
            ts: "2026-10-06T10:00:00.000Z",
          },
        ]
      : [];
    workspace.active_tasks =
      workspace.active_tasks?.map((task) =>
        task.task_id === gatesTask
          ? { ...task, title: state.longTitle ? gatesTitle : visualTitle, nodes }
          : task,
      ) ?? null;
    if (state.trees && workspace.active_tasks) {
      const parent = workspace.active_tasks.find((task) => task.task_id === gatesTask)!;
      Object.assign(parent, { child_count: 2, open_child_count: 1, pending_absorb_count: 2 });
      parent.children = [
        {
          task_id: visualTreeChildren.ended,
          title: "已结束活动家族子任务 " + gatesTitle,
          status: "CLOSED",
          endpoint: parent.endpoint,
          created_at: parent.updated_at,
          closed_at: parent.updated_at,
          absorbed: [],
          discarded: [],
          pending: [],
          pending_without_repos: false,
        },
      ];
      workspace.active_tasks.push({
        ...parent,
        task_id: visualTreeChildren.active,
        parent_task_id: gatesTask,
        parent: { task_id: gatesTask, title: parent.title, status: parent.status },
        title: "活动任务缩进卡片 " + gatesTitle,
        children: [],
        child_count: 0,
        evidence_summary: treeEvidence,
      });
    }
    await route.fulfill({ response, json: workspace });
  });
  await page.route(/\/api\/instances\/alpha\/archived\?/, async (route) => {
    const response = await route.fetch();
    const data: ArchivedData = await response.json();
    if (state.trees) {
      const archive = data.archived_tasks.find((task) => task.task_id === archiveTask);
      if (archive) {
        archive.title = visualArchiveTitle;
        data.archived_tasks.push({
          ...archive,
          ...terminalFields,
          task_id: visualTreeChildren.archived,
          parent: { task_id: archiveTask, title: archive.title, status: archive.status },
          title: "归档树子任务 " + gatesTitle,
        } as ArchivedData["archived_tasks"][number]);
        data.total++;
      }
    }
    await route.fulfill({ response, json: data });
  });
  await page.route(origin + visualApi + "/alpha/tasks/" + gatesTask + "/workflow", async (route) => {
    const response = await route.fetch();
    const detail: WorkflowData = await response.json();
    detail.task.title = state.longTitle ? gatesTitle : visualTitle;
    await route.fulfill({ response, json: detail });
  });
  // Synthetic edge responses carry the actual instance binding.
  const workspace = await page.request.get(origin + workspaceApi);
  const headers = { "x-forge-binding": workspace.headers()["x-forge-binding"] };
  await page.route(new RegExp(visualApi + "/alpha(?:/tasks/" + primaryTask + ")?/cost(?:\\?|$)"), (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const task = pathname === visualTaskApi + "/cost";
    return route.fulfill({ headers, json: costReport(task, Number(searchParams.get("days") ?? 30)) });
  });
  await page.route(new RegExp(visualTaskApi + "/changes(?:\\?|$)"), (route) => {
    const list: ChangeList = {
      task_id: primaryTask,
      available: true,
      selected: selection,
      repos: [{ repo: selection.repo, branch: selection.branch }],
      commits: [{ sha: selection.head_sha!, title: "校准读数显示" }],
      files,
      totals: { files: 2, added: 4, deleted: 2 },
      warnings: [],
    };
    return route.fulfill({ headers, json: list });
  });
  await page.route(new RegExp(visualTaskApi + "/diff(?:\\?|$)"), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    const file = files.find((item) => item.path === path);
    if (!file) return route.abort();
    const value: FileDiff = {
      ...selection,
      ...file,
      available: true,
      truncated: false,
      warnings: [],
      hunks: [
        {
          old_start: 7,
          old_count: 2,
          new_start: 7,
          new_count: 3,
          lines: [
            { type: "context", old_line: 7, new_line: 7, text: "export function readScale() {" },
            { type: "delete", old_line: 8, new_line: null, text: "  return readLegacyScale();" },
            { type: "add", old_line: null, new_line: 8, text: "  return readCurrentScale();" },
            {
              type: "add",
              old_line: null,
              new_line: 9,
              text: path === patchFiles[0] ? "}" : "  // " + "wide reading ".repeat(25) + endMarker,
            },
          ],
        },
      ],
    };
    return route.fulfill({ headers, json: value });
  });
  return state;
}
