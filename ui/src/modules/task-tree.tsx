import { createContext, type ComponentChildren } from "preact";
import { useCallback, useContext, useState } from "preact/hooks";
import type { Overview, OverviewTask } from "../contracts";
import { ChevronRight } from "../icons";

export type ActiveTask = Overview["active_tasks"][number];
export type ArchivedTask = Overview["archived_tasks"][number];
type TaskTreeChild = { source: "active"; task: ActiveTask } | { source: "archived"; task: ArchivedTask };

interface TaskTree<T> {
  task: T;
  children: readonly TaskTreeChild[];
}

interface TaskForest {
  active: TaskTree<ActiveTask>[];
  archived: TaskTree<ArchivedTask>[];
  known: ReadonlySet<string>;
}

const forests = new WeakMap<Overview, TaskForest>();

/** Share the two-level projection across the cockpit modules for each immutable snapshot. */
export function taskForest(overview: Overview): TaskForest {
  const cached = forests.get(overview);
  if (cached) return cached;

  const known = new Set<string>();
  for (const task of overview.active_tasks) known.add(task.task_id);
  for (const task of overview.archived_tasks) known.add(task.task_id);

  const children = new Map<string, TaskTreeChild[]>();
  // Resolve parents before filtering and preserve active-before-archived sibling order.
  function addChild(row: TaskTreeChild) {
    const parent = row.task.parent_task_id;
    if (!parent || !known.has(parent)) return false;
    const siblings = children.get(parent);
    if (siblings) siblings.push(row);
    else children.set(parent, [row]);
    return true;
  }

  const activeRoots: ActiveTask[] = [];
  const archivedRoots: ArchivedTask[] = [];
  for (const task of overview.active_tasks) {
    if (!addChild({ source: "active", task })) activeRoots.push(task);
  }
  for (const task of overview.archived_tasks) {
    if (!addChild({ source: "archived", task })) archivedRoots.push(task);
  }

  const treeFor = <T extends OverviewTask>(task: T): TaskTree<T> => ({
    task,
    children: children.get(task.task_id) ?? [],
  });
  const forest = { active: activeRoots.map(treeFor), archived: archivedRoots.map(treeFor), known };
  forests.set(overview, forest);
  return forest;
}

interface TaskTreeExpansion {
  expanded: ReadonlySet<string>;
  toggle: (taskId: string) => void;
}

const ExpansionContext = createContext<TaskTreeExpansion>({
  expanded: new Set(),
  toggle: () => undefined,
});

/** Share manual choices across both regions of one mounted instance. */
export function TaskTreeExpansionProvider({ children }: { children: ComponentChildren }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((taskId: string) => setExpanded((current) => toggleTaskId(current, taskId)), []);
  return <ExpansionContext.Provider value={{ expanded, toggle }}>{children}</ExpansionContext.Provider>;
}

/** Return the manual choices for the current instance's task forest. */
export function useTaskTreeExpansion() {
  return useContext(ExpansionContext);
}

/** Toggle membership without modifying the previous render's state. */
export function toggleTaskId(current: ReadonlySet<string>, taskId: string) {
  const next = new Set(current);
  if (!next.delete(taskId)) next.add(taskId);
  return next;
}

/** Link a native disclosure button to its always-mounted list or table row group. */
export function TaskTreeToggle({
  task,
  count,
  active,
  open,
  controls,
  onToggle,
}: {
  task: OverviewTask;
  count: number;
  active?: boolean;
  open: boolean;
  controls: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      class="task-tree-toggle"
      aria-label={`${open ? "收起" : "展开"}子任务 ${task.title || task.task_id}`}
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
    >
      <ChevronRight size={15} aria-hidden="true" />
      <span class="task-child-counts">
        {count} 个子任务
        {active && (
          <>
            {" · "}
            <span>{task.open_child_count} 活动</span>
            {" · "}
            <span data-pending={task.pending_absorb_count > 0}>{task.pending_absorb_count} 待吸收</span>
          </>
        )}
      </span>
    </button>
  );
}
