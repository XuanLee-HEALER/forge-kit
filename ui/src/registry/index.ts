import { ChangedFiles, GitDiffViewer } from "../modules/changes";
import { changeTopics } from "../modules/changes/state";
import { CostDrawer } from "../modules/cost";
import { ActiveTasksGrid, ArchivedTasksTable, AttentionQueue } from "../modules/cockpit";
import { SessionInspector } from "../modules/sessions/inspector";
import { AgentSessionTree, sessionListTopics } from "../modules/sessions/list";
import { LedgerEventsDrawer, SpecRunViewer } from "../modules/task-dig";
import { GateMatrix, MilestoneTimeline } from "../modules/task-summary";
import type { Slot, UiModule } from "./types";

// Add module declarations here at build time. See ui/API.md for a complete example.
const entries: UiModule[] = [
  {
    id: "attention",
    slot: "cockpit",
    title: "待办队列",
    order: 10,
    defaultOpen: true,
    lazy: false,
    topics: ["ledger.milestone", "approval.changed", "instance.health"],
    component: AttentionQueue,
  },
  {
    id: "active",
    slot: "cockpit",
    title: "活动任务",
    order: 20,
    defaultOpen: true,
    lazy: false,
    topics: ["ledger.milestone", "approval.changed", "instance.health"],
    component: ActiveTasksGrid,
  },
  {
    id: "archived",
    slot: "cockpit",
    title: "归档任务",
    order: 30,
    defaultOpen: true,
    lazy: false,
    topics: ["ledger.milestone", "instance.health"],
    component: ArchivedTasksTable,
  },
  {
    id: "gate-matrix",
    slot: "task-summary",
    title: "门禁矩阵",
    order: 10,
    defaultOpen: true,
    lazy: false,
    topics: ["ledger.milestone", "approval.changed", "instance.health"],
    component: GateMatrix,
  },
  {
    id: "milestone-timeline",
    slot: "task-summary",
    title: "关键里程碑",
    order: 20,
    defaultOpen: true,
    lazy: false,
    topics: ["ledger.milestone", "instance.health"],
    component: MilestoneTimeline,
  },
  {
    id: "session-tree",
    slot: "task-summary",
    title: "会话树",
    order: 30,
    defaultOpen: true,
    lazy: false,
    topics: sessionListTopics,
    component: AgentSessionTree,
  },
  {
    id: "changed-files",
    slot: "task-summary",
    title: "变更文件",
    order: 40,
    defaultOpen: true,
    lazy: false,
    topics: changeTopics,
    component: ChangedFiles,
  },
  {
    id: "spec-run-viewer",
    slot: "task-dig",
    title: "规格与运行文件",
    order: 10,
    defaultOpen: false,
    lazy: true,
    topics: ["ledger.milestone", "instance.health"],
    component: SpecRunViewer,
  },
  {
    id: "ledger-events",
    slot: "task-dig",
    title: "账本事件",
    order: 20,
    defaultOpen: false,
    lazy: true,
    topics: ["ledger.milestone", "instance.health"],
    component: LedgerEventsDrawer,
  },
  {
    id: "session-inspector",
    slot: "task-dig",
    title: "会话检查",
    order: 30,
    defaultOpen: false,
    lazy: true,
    topics: ["session.activity", "instance.health"],
    component: SessionInspector,
  },
  {
    id: "git-diff",
    slot: "task-dig",
    title: "代码差异",
    order: 40,
    defaultOpen: false,
    lazy: true,
    topics: changeTopics,
    component: GitDiffViewer,
  },
  {
    id: "cost-analytics",
    slot: "task-dig",
    title: "成本与返工",
    order: 50,
    defaultOpen: false,
    lazy: true,
    topics: ["ledger.milestone", "instance.health"],
    component: CostDrawer,
  },
];

/** Return the modules declared for a standard slot, in ascending display order. */
export const modulesFor = (slot: Slot): UiModule[] =>
  entries.filter((entry) => entry.slot === slot).sort((a, b) => a.order - b.order);
