import type { ComponentType } from "react";
import type { ChangeMode, Overview, StageId, TaskDetail, Topic } from "../contracts";

import type { WorkflowData } from "../pipeline/types";
import type { WorkspaceData } from "../telemetry/types";

export const taskTabs = {
  overview: "门禁与进展",
  sessions: "会话",
  changes: "变更",
  artifacts: "文件与事件",
  cost: "成本",
} as const;

export type TaskTab = keyof typeof taskTabs;
export const taskTabOrder: readonly TaskTab[] = Object.keys(taskTabs) as TaskTab[];
export type Slot = "cockpit" | "global" | TaskTab;
export type ArtifactView = "files" | "events";
export type DigTarget =
  | { kind: "artifact"; scope: "spec" | "run"; path?: string }
  | { kind: "event"; seq?: number }
  | { kind: "session"; sessionId: string }
  | { kind: "diff"; repo: string; path: string; mode: ChangeMode; commit?: string };

/** Route, visibility, and refresh state supplied by the shell to a mounted module. */
export interface ModuleProps {
  instanceId: string;
  taskId?: string;
  open: boolean;
  /** Pass through to useResource for matching notices and snapshot recovery. Git uses this only for hints. */
  revision: number;
  /** Shared revision for the task session snapshot used by the tree and inspector. */
  sessionRevision?: number;
  /** Delay the initial session tree read until the task stream observes it. */
  sessionObservationPending?: boolean;
  /** Changes when continuity with the live stream is lost or restored. */
  connectionRevision?: number;
  /** Accepted primary projection for the instance workspace. */
  workspace?: WorkspaceData;
  /** Accepted primary projection for the task workspace. */
  workflow?: WorkflowData;
  overview?: Overview;
  /** Legacy detail, supplied to open L3 evidence modules. */
  task?: TaskDetail;
  gateOpen?: Partial<Record<StageId, boolean>>;
  toggleGate?: (stage: StageId) => void;
  target?: DigTarget;
  /** Navigate to the task workspace for this target and deliver its in-memory position. */
  openDig: (target: DigTarget) => void;
}

/** Build-time declaration consumed by the shell from the registry entries. */
export type UiModule = {
  id: string;
  title: string;
  order: number;
  defaultOpen: boolean;
  /** Defer mounting a closed module within its active workspace. */
  lazy: boolean;
  topics: readonly Topic[];
  /** L3 extensions receive legacy detail when open unless they opt out. */
  needsTaskDetail?: boolean;
  component: ComponentType<ModuleProps>;
} & ({ slot: "artifacts"; artifactView: ArtifactView } | { slot: Exclude<Slot, "artifacts"> });
