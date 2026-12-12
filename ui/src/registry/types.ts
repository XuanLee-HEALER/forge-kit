import type { ComponentType } from "preact";
import type { Topic } from "../contracts";

export type Slot = "cockpit" | "task-summary" | "task-dig" | "global";
export type DigTarget =
  | { kind: "artifact"; scope: "spec" | "run"; path?: string }
  | { kind: "event"; seq?: number };

export interface ModuleProps {
  instanceId: string;
  taskId?: string;
  open: boolean;
  revision: number;
  target?: DigTarget;
  openDig: (target: DigTarget) => void;
}

export interface UiModule {
  id: string;
  slot: Slot;
  title: string;
  order: number;
  defaultOpen: boolean;
  lazy: boolean;
  topics: readonly Topic[];
  component: ComponentType<ModuleProps>;
}
