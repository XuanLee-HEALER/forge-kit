import { changeTopics, ChangesWorkspace } from "../modules/changes";
import { CostDrawer } from "../modules/cost";
import { ActiveTasksGrid, ArchivedTasksTable, AttentionQueue } from "../modules/cockpit";
import { SessionsWorkspace } from "../modules/sessions";
import { sessionListTopics } from "../modules/sessions/list";
import { LedgerEventsDrawer, SpecRunViewer } from "../modules/task-dig";
import { GateMatrix, MilestoneTimeline } from "../modules/task-summary";
import type { ArtifactView, Slot, UiModule } from "./types";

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
    slot: "overview",
    title: "门禁矩阵",
    order: 10,
    defaultOpen: true,
    lazy: false,
    topics: ["ledger.milestone", "approval.changed", "instance.health"],
    component: GateMatrix,
  },
  {
    id: "milestone-timeline",
    slot: "overview",
    title: "关键里程碑",
    order: 20,
    defaultOpen: true,
    lazy: false,
    topics: ["ledger.milestone", "instance.health"],
    component: MilestoneTimeline,
  },
  {
    id: "session-tree",
    slot: "sessions",
    title: "会话树",
    order: 10,
    defaultOpen: true,
    lazy: true,
    topics: sessionListTopics,
    component: SessionsWorkspace,
  },
  {
    id: "changed-files",
    slot: "changes",
    title: "变更文件",
    order: 10,
    defaultOpen: true,
    lazy: true,
    topics: changeTopics,
    component: ChangesWorkspace,
  },
  {
    id: "spec-run-viewer",
    slot: "artifacts",
    artifactView: "files",
    title: "规格与运行文件",
    order: 10,
    defaultOpen: true,
    lazy: true,
    topics: ["ledger.milestone", "instance.health"],
    component: SpecRunViewer,
  },
  {
    id: "ledger-events",
    slot: "artifacts",
    artifactView: "events",
    title: "账本事件",
    order: 10,
    defaultOpen: true,
    lazy: true,
    topics: ["ledger.milestone", "instance.health"],
    component: LedgerEventsDrawer,
  },
  {
    id: "cost-analytics",
    slot: "cost",
    title: "成本与返工",
    order: 10,
    defaultOpen: true,
    lazy: true,
    topics: ["ledger.milestone", "instance.health"],
    component: CostDrawer,
  },
];

/** Return ordered modules for the active workspace and, when applicable, the selected artifact view. */
export const modulesFor = (slot: Slot, artifactView: ArtifactView = "files"): UiModule[] =>
  entries
    .filter(
      (entry) => entry.slot === slot && (entry.slot !== "artifacts" || entry.artifactView === artifactView),
    )
    .sort((a, b) => a.order - b.order);
