import type { KeyboardEvent } from "react";
import { useLayoutEffect, useState } from "react";
import { type WorkflowData, Workflow } from "./pipeline";
import { BindingLine, State } from "./components";
import type { Topic } from "./contracts";
import { sessionListTopics } from "./modules/sessions/list";
import type { useLive } from "./realtime";
import { ModuleStack } from "./registry/stack";
import { type DigTarget, type TaskTab, taskTabOrder, taskTabs } from "./registry/types";
import { selectTaskTab, taskTabHref, type TaskTarget } from "./route";
export const detailTopics: readonly Topic[] = ["ledger.milestone", "approval.changed", "instance.health"];
const digTabs: Record<DigTarget["kind"], TaskTab> = {
  artifact: "artifacts",
  event: "artifacts",
  session: "sessions",
  diff: "changes",
};
const tabs = taskTabOrder;
function TaskTabs({ tab, activate }: { tab: TaskTab; activate: (tab: TaskTab) => void }) {
  const [focus, setFocus] = useState({ selected: tab, entry: tab });
  const entry = focus.selected === tab ? focus.entry : tab;
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const offset = event.key === "ArrowLeft" ? -1 : 1;
    const next = tabs[(index + offset + tabs.length) % tabs.length];
    document.getElementById(`task-tab-${next}`)?.focus();
  };
  return (
    <div
      className="task-tabs"
      role="tablist"
      aria-label="任务工作区"
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setFocus({ selected: tab, entry: tab });
        }
      }}
    >
      {tabs.map((id, index) => (
        <button
          key={id}
          className="control task-tab"
          id={`task-tab-${id}`}
          type="button"
          role="tab"
          tabIndex={entry === id ? 0 : -1}
          aria-selected={tab === id}
          aria-controls={`task-panel-${id}`}
          onFocus={() => setFocus({ selected: tab, entry: id })}
          onKeyDown={(event) => onKeyDown(event, index)}
          onClick={() => activate(id)}
        >
          {taskTabs[id]}
        </button>
      ))}
    </div>
  );
}

function ArtifactViews({
  showEvents,
  select,
}: {
  showEvents: boolean;
  select: (showEvents: boolean) => void;
}) {
  return (
    <div className="artifact-views" role="group" aria-label="文件与事件视图">
      <button className="control" type="button" aria-pressed={!showEvents} onClick={() => select(false)}>
        规格与运行文件
      </button>
      <button className="control" type="button" aria-pressed={showEvents} onClick={() => select(true)}>
        账本事件
      </button>
    </div>
  );
}

/** Only mount evidence for an explicitly selected tab. */
export function TaskPage({
  instanceId,
  taskId,
  tab,
  target,
  live,
  navigate,
  workflow,
}: {
  instanceId: string;
  taskId: string;
  tab: TaskTab;
  target?: TaskTarget;
  live: ReturnType<typeof useLive>;
  navigate: (href: string, replace?: boolean, target?: TaskTarget) => void;
  workflow: WorkflowData;
}) {
  const parentId = workflow.task.parent_task_id ?? null;
  useLayoutEffect(() => {
    live.parentId.current = parentId;
    return () => {
      live.parentId.current = null;
    };
  }, [live.parentId, parentId]);
  const activate = (next: TaskTab, position?: TaskTarget) =>
    navigate(taskTabHref(instanceId, taskId, next), false, position);
  const openDig = (position: DigTarget) => activate(digTabs[position.kind], position);
  const showEvents = tab === "artifacts" && target?.kind === "event";
  const moduleProps = {
    instanceId,
    taskId,
    sessionRevision: live.revision(sessionListTopics, taskId),
    connectionRevision: live.connectionRevision,
    target: target?.kind === "gate" ? undefined : target,
    openDig,
  };
  return (
    <>
      {tab !== "overview" && (
        <header className="task-heading">
          <div className="task-heading-title">
            <div>
              <code>{taskId}</code>
              <h1>{workflow.task.title}</h1>
            </div>
            {workflow.readiness?.state && <State state={workflow.readiness.state} />}
          </div>
          {workflow.task_repos?.map((repo, index) => (
            <BindingLine
              key={index}
              repo={repo.repo ?? "未知"}
              branch={repo.branch}
              sha={repo.head_sha}
              freeze={repo.freeze_seq}
            />
          ))}
        </header>
      )}
      <TaskTabs
        tab={tab}
        activate={(next) => selectTaskTab({ instanceId, taskId, tab, target }, navigate, next)}
      />
      {tabs.map((id) => (
        <div
          key={id}
          className="task-panel"
          id={`task-panel-${id}`}
          role="tabpanel"
          aria-labelledby={`task-tab-${id}`}
          hidden={tab !== id}
        >
          {tab === id &&
            (id === "overview" ? (
              <Workflow data={workflow} {...{ instanceId, taskId, openDig }} />
            ) : (
              <>
                {id === "artifacts" && (
                  <ArtifactViews
                    showEvents={showEvents}
                    select={(events) => activate("artifacts", events ? { kind: "event" } : undefined)}
                  />
                )}
                <ModuleStack
                  slot={id}
                  artifactView={showEvents ? "events" : "files"}
                  live={live}
                  props={moduleProps}
                />
              </>
            ))}
        </div>
      ))}
    </>
  );
}
