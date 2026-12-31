import { changeTopics, ChangesWorkspace } from "../modules/changes";
import { CostDrawer } from "../modules/cost";
import { SessionsWorkspace } from "../modules/sessions";
import { sessionListTopics } from "../modules/sessions/list";
import { LedgerEventsDrawer, SpecRunViewer } from "../modules/task-dig";
import type { ArtifactView, Slot, UiModule } from "./types";

// Add module declarations here at build time. See ui/API.md for a complete example.
// Workspace and Workflow own their built-in layouts; these slots remain open for extensions.
const entries: UiModule[] = [
  {
    id: "session-tree",
    slot: "sessions",
    title: "会话树",
    order: 10,
    defaultOpen: true,
    lazy: true,
    needsTaskDetail: false,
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
    needsTaskDetail: false,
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
    needsTaskDetail: false,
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
    needsTaskDetail: false,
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
    needsTaskDetail: false,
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
