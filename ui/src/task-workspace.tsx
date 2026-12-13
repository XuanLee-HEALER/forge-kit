import { ArrowLeft } from "lucide-preact";
import type { ComponentChildren, JSX } from "preact";
import { useLayoutEffect, useState } from "preact/hooks";
import { instanceHref, taskApi, useResource } from "./client";
import { BindingLine, ResourceView, stageNames, State } from "./components";
import type { StageId, TaskDetail, Topic } from "./contracts";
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
const stages = Object.keys(stageNames) as StageId[];

function TaskHeader({
  instanceId,
  taskId,
  detail,
  openGate,
}: {
  instanceId: string;
  taskId: string;
  detail?: TaskDetail;
  openGate: (stage: StageId) => void;
}) {
  const attachments = detail?.readiness.attachments;
  const bindings = attachments?.length ? attachments : detail?.task_repos;
  return (
    <header class="task-heading">
      <a class="back-link" href={instanceHref(instanceId)}>
        <ArrowLeft size={16} aria-hidden="true" />
        工作台总览
      </a>
      <div class="task-heading-title">
        <div>
          <code>{taskId}</code>
          {detail && <h1>{detail.task.title}</h1>}
        </div>
        {detail && <State state={detail.readiness.state} />}
      </div>
      {bindings && (
        <div class="task-attachments" role="region" aria-label="当前仓库版本" tabIndex={0}>
          {bindings.length === 0 && <span class="muted">没有可核对的仓库挂载。</span>}
          {bindings.map((entry, index) => (
            <BindingLine
              key={index}
              repo={entry.repo}
              branch={entry.branch}
              sha={entry.head_sha}
              freeze={"freeze_seq" in entry ? entry.freeze_seq : detail?.spec.freeze_seq}
            />
          ))}
        </div>
      )}
      <nav class="task-stage-links" aria-label="四阶段门禁进度">
        {stages.map((id) => {
          const stage = detail?.stages.find((entry) => entry.id === id);
          return (
            <button class="control task-stage" key={id} type="button" onClick={() => openGate(id)}>
              <strong>{stageNames[id]}</strong>
              <State state={stage?.state ?? "unknown"} />
              {stage && <small class="muted">{stage.missing.length} 项缺口</small>}
            </button>
          );
        })}
      </nav>
    </header>
  );
}

function TaskTabs({ tab, activate }: { tab: TaskTab; activate: (tab: TaskTab) => void }) {
  const [focus, setFocus] = useState({ selected: tab, entry: tab });
  const entry = focus.selected === tab ? focus.entry : tab;
  const onKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const offset = event.key === "ArrowLeft" ? -1 : 1;
    const next = tabs[(index + offset + tabs.length) % tabs.length];
    document.getElementById(`task-tab-${next}`)?.focus();
  };
  return (
    <div
      class="task-tabs"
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
          class="control task-tab"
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
    <div class="artifact-views" role="group" aria-label="文件与事件视图">
      <button class="control" type="button" aria-pressed={!showEvents} onClick={() => select(false)}>
        规格与运行文件
      </button>
      <button class="control" type="button" aria-pressed={showEvents} onClick={() => select(true)}>
        账本事件
      </button>
    </div>
  );
}

/** Keep an activated Git panel across temporary detail errors and require a fresh action after invalidation. */
function TaskChanges({
  invalidated,
  ready,
  children,
}: {
  invalidated: boolean;
  ready: boolean;
  children: ComponentChildren;
}) {
  const [needsRefresh, setNeedsRefresh] = useState(false);
  if (invalidated) {
    if (!needsRefresh) setNeedsRefresh(true);
    return null;
  }
  if (!needsRefresh) return children;
  return ready ? (
    <div class="change-scope">
      <div class="change-refresh">
        <button class="control" type="button" onClick={() => setNeedsRefresh(false)}>
          刷新变更
        </button>
      </div>
    </div>
  ) : null;
}

/** Own one task detail observation and mount only the active workspace's resource consumers. */
export function TaskPage({
  instanceId,
  taskId,
  tab,
  target,
  live,
  navigate,
}: {
  instanceId: string;
  taskId: string;
  tab: TaskTab;
  target?: TaskTarget;
  live: ReturnType<typeof useLive>;
  navigate: (href: string, replace?: boolean, target?: TaskTarget) => void;
}) {
  const request = useResource<TaskDetail>(taskApi(instanceId, taskId), live.revision(detailTopics, taskId));
  const detail = request.resource.state === "ready" ? request.resource.value : undefined;
  const [gateOpen, setGateOpen] = useState<Partial<Record<StageId, boolean>>>({});
  useLayoutEffect(() => {
    if (!detail) return;
    setGateOpen((current) => {
      const missing = detail.stages.filter(({ id }) => current[id] === undefined);
      if (missing.length === 0) return current;
      const next = { ...current };
      for (const stage of missing) next[stage.id] = stage.state === "fail" || stage.state === "insufficient";
      return next;
    });
  }, [detail]);

  const gateTarget = tab === "overview" && target?.kind === "gate" ? target : undefined;
  const visibleGate = gateTarget && detail?.stages.some(({ id }) => id === gateTarget.stage);
  useLayoutEffect(() => {
    if (gateTarget && visibleGate) {
      document.querySelector<HTMLElement>(`#gate-${gateTarget.stage} > summary`)?.focus();
    }
  }, [gateTarget, visibleGate]);

  const activate = (next: TaskTab, position?: TaskTarget) =>
    navigate(taskTabHref(instanceId, taskId, next), false, position);

  const showEvents = tab === "artifacts" && target?.kind === "event";
  const moduleProps = {
    instanceId,
    taskId,
    task: detail,
    gateOpen,
    toggleGate: (stage: StageId) => setGateOpen((current) => ({ ...current, [stage]: !current[stage] })),
    sessionRevision: live.revision(sessionListTopics, taskId),
    connectionRevision: live.connectionRevision,
    target: target?.kind === "gate" ? undefined : target,
    openDig: (position: DigTarget) => activate(digTabs[position.kind], position),
  };
  const detailFailed = request.resource.state === "failed";
  const detailInvalidated = request.resource.state === "failed" && request.resource.invalidated === true;
  return (
    <>
      <TaskHeader
        instanceId={instanceId}
        taskId={taskId}
        detail={detail}
        openGate={(stage) => {
          setGateOpen((current) => ({ ...current, [stage]: true }));
          activate("overview", { kind: "gate", stage });
        }}
      />
      <TaskTabs
        tab={tab}
        activate={(next) => selectTaskTab({ instanceId, taskId, tab, target }, navigate, next)}
      />
      <ResourceView {...request}>{() => null}</ResourceView>
      {tabs.map((id) => (
        <div
          key={id}
          class="task-panel"
          id={`task-panel-${id}`}
          role="tabpanel"
          aria-labelledby={`task-tab-${id}`}
          hidden={tab !== id}
        >
          {tab === id && id === "changes" && (
            <TaskChanges invalidated={detailInvalidated} ready={detail !== undefined}>
              <ModuleStack slot="changes" live={live} props={moduleProps} />
            </TaskChanges>
          )}
          {tab === id && id !== "changes" && !detailFailed && (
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
                globals={id === "overview"}
                live={live}
                props={moduleProps}
              />
            </>
          )}
        </div>
      ))}
    </>
  );
}
