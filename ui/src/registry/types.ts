import type { ComponentType } from "preact";
import type { ChangeMode, Topic } from "../contracts";

export type Slot = "cockpit" | "task-summary" | "task-dig" | "global";
export type DigTarget =
  | { kind: "artifact"; scope: "spec" | "run"; path?: string }
  | { kind: "event"; seq?: number }
  | { kind: "session"; sessionId: string }
  | { kind: "diff"; repo: string; path: string; mode: ChangeMode };

/** Route, visibility, and refresh state supplied by the shell to a mounted module. */
export interface ModuleProps {
  instanceId: string;
  taskId?: string;
  open: boolean;
  /** Pass through to useResource to refresh on matching notices and snapshot recovery. */
  revision: number;
  /** Shared revision for the task session snapshot used by the tree and inspector. */
  sessionRevision?: number;
  /** Changes when the drawer loses or regains continuity with the live ledger. */
  connectionRevision?: number;
  target?: DigTarget;
  /** From a task page, open the built-in artifact, event, session, or diff drawer at the given target. */
  openDig: (target: DigTarget) => void;
}

/** Build-time declaration consumed by the shell from the registry entries. */
export interface UiModule {
  id: string;
  slot: Slot;
  title: string;
  order: number;
  defaultOpen: boolean;
  /** Defer mounting while closed. The component is imported at build time. */
  lazy: boolean;
  topics: readonly Topic[];
  component: ComponentType<ModuleProps>;
}
