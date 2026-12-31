import { costHref, instanceHref, taskHref } from "./client";
import type { Instance, Task } from "./contracts";
import { type TaskTab, taskTabOrder, taskTabs } from "./registry/types";

type Destination =
  | { kind: "tab"; id: TaskTab }
  | { kind: "instance"; id: string; current: boolean; offline: boolean }
  | { kind: "page"; id: string; href: string }
  | { kind: "task"; id: string; href: string; status: Task["status"]; instanceId: string; parentId?: string };

export type JumpTarget = Destination & {
  key: string;
  label: string;
};

interface JumpGroup {
  label: string;
  entries: JumpTarget[];
}

function target(entry: Destination & { label: string }): JumpTarget {
  return { ...entry, key: `${entry.kind}-${encodeURIComponent(entry.id)}` };
}

/** Project only local candidates in display order. Missing bindings and snapshots remove their own groups. */
export function jumpTargets(
  instanceId: string | undefined,
  taskId: string | undefined,
  instances: Instance[] | undefined,
  selectedInstanceId: string | undefined,
  globalTasks?: Array<{
    instanceId: string;
    task: Pick<Task, "task_id" | "title" | "status"> & { parent_task_id?: string | null };
  }>,
): JumpGroup[] {
  const groups: JumpGroup[] = [];
  if (instanceId) {
    if (taskId) {
      groups.push({
        label: "任务标签",
        entries: taskTabOrder.map((id) => target({ kind: "tab", id, label: taskTabs[id] })),
      });
    }
    groups.push({
      label: "页面",
      entries: [
        target({ kind: "page", id: "overview", label: "工作台总览", href: instanceHref(instanceId) }),
        target({ kind: "page", id: "cost", label: "成本与返工", href: costHref(instanceId) }),
      ],
    });
  }
  if (globalTasks?.length)
    groups.push({
      label: "任务",
      entries: [
        ...globalTasks.filter((row) => row.instanceId === selectedInstanceId),
        ...globalTasks.filter((row) => row.instanceId !== selectedInstanceId),
      ].map(({ instanceId, task }) => ({
        ...target({
          kind: "task",
          id: task.task_id,
          label: task.title,
          status: task.status,
          instanceId,
          href: taskHref(instanceId, task.task_id),
          ...(task.parent_task_id && { parentId: task.parent_task_id }),
        }),
        key: `task-${encodeURIComponent(instanceId)}-${encodeURIComponent(task.task_id)}`,
      })),
    });
  if (instances?.length) {
    groups.push({
      label: "工作台",
      entries: instances.map((instance) =>
        target({
          kind: "instance",
          id: instance.id,
          label: instance.name,
          current: instance.id === selectedInstanceId,
          offline: instance.online === false,
        }),
      ),
    });
  }
  return groups;
}

/** Match names, IDs and parent IDs without changing group or entry order. */
export function matchJumpTargets(groups: JumpGroup[], query: string): JumpGroup[] {
  const term = query.trim().toLowerCase();
  return groups.flatMap(({ label, entries }) => {
    const matching = term
      ? entries.filter(
          (entry) =>
            entry.label.toLowerCase().includes(term) ||
            entry.id.toLowerCase().includes(term) ||
            (entry.kind === "task" &&
              (entry.instanceId.toLowerCase().includes(term) ||
                entry.parentId?.toLowerCase().includes(term))),
        )
      : entries;
    return matching.length ? [{ label, entries: matching }] : [];
  });
}
