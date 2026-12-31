import { Fragment, useMemo } from "react";
import { costHref, taskHref } from "../client";
import { timestamp } from "../components";
import type { Attention } from "../contracts";
import { InteractionDetails, useInteractionState } from "../interaction-state";
import { TaskEvidenceHistory } from "../modules/evidence-history";
import type { useLive } from "../realtime";
import { Archived } from "./archived";
import { Blueprint } from "./blueprint";
import {
  Disclosure,
  FreshnessNote,
  HealthSummary,
  numberText,
  Placeholder,
  Signal,
  TableFrame,
  TaskNodes,
} from "./shared";
import type { WorkspaceData, WorkspaceTask } from "./types";

function AttentionBar({ attention, instanceId }: { attention: Attention[] | null; instanceId: string }) {
  if (attention == null)
    return (
      <div className="telemetry-panel">
        <Placeholder>待关注事项未知</Placeholder>
      </div>
    );
  if (!attention.length) return null;
  return (
    <section className="telemetry-attention">
      <h2>
        待办队列 <span className="telemetry-mono">{attention.length}</span>
      </h2>
      <ul className="telemetry-records">
        {attention.map((item) => (
          <li key={`${item.kind}:${item.id}:${item.task_id ?? ""}`}>
            <Signal
              value={item.status}
              tone={item.kind === "blocker" && item.status === "OPEN" ? "fail" : undefined}
            />
            <span className="telemetry-tag">{item.kind}</span>
            {item.task_id ? (
              <a href={taskHref(instanceId, item.task_id)}>{item.title}</a>
            ) : (
              <span>{item.title}</span>
            )}
            <span className="telemetry-subtle telemetry-mono">
              {item.id} · {timestamp(item.ts)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function indexTree(tasks: WorkspaceTask[]) {
  const identities = new Set(tasks.map((task) => task.task_id));
  const children = new Map<string, WorkspaceTask[]>();
  const roots: WorkspaceTask[] = [];
  for (const task of tasks) {
    const parent = task.parent?.task_id ?? task.parent_task_id;
    if (parent && identities.has(parent)) {
      const siblings = children.get(parent) ?? [];
      siblings.push(task);
      children.set(parent, siblings);
    } else roots.push(task);
  }
  return { children, roots };
}

function ActiveTable({ tasks, instanceId }: { tasks: WorkspaceTask[]; instanceId: string }) {
  const [expanded, setExpanded] = useInteractionState<Set<string>>("workspace.expanded", () => new Set());
  const tree = useMemo(() => indexTree(tasks), [tasks]);
  function toggle(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function row(task: WorkspaceTask, depth: number) {
    const children = tree.children.get(task.task_id) ?? [];
    const activeIds = new Set(children.map((child) => child.task_id));
    const otherChildren = task.children.filter((child) => !activeIds.has(child.task_id));
    const hasChildren = children.length > 0 || otherChildren.length > 0;
    const isExpanded = expanded.has(task.task_id);
    return (
      <Fragment key={task.task_id}>
        <tr>
          <td>
            <div className="telemetry-tree-cell">
              {Array.from({ length: depth }, (_, i) => (
                <span key={i} className="telemetry-tree-indent" />
              ))}
              {hasChildren ? (
                <button
                  type="button"
                  className="telemetry-tree-toggle"
                  aria-label={`${isExpanded ? "收起" : "展开"}子任务 ${task.title}`}
                  aria-expanded={isExpanded}
                  onClick={() => toggle(task.task_id)}
                >
                  {isExpanded ? "⌄" : "›"}
                </button>
              ) : (
                <span className="telemetry-tree-spacer" />
              )}
              <div>
                <a className="telemetry-task-title" href={taskHref(instanceId, task.task_id)}>
                  {task.title}
                </a>
                <span className="telemetry-task-id">{task.task_id}</span>
                {task.parent && depth === 0 && (
                  <a className="telemetry-subtle" href={taskHref(instanceId, task.parent.task_id)}>
                    父任务 {task.parent.title}
                  </a>
                )}
                {!task.parent && task.parent_task_id && depth === 0 && (
                  <span className="telemetry-subtle">
                    父任务 <code>{task.parent_task_id}</code>
                  </span>
                )}
                <Signal value={task.status} />
                <span className="telemetry-subtle">
                  终点 {task.endpoint} · 验证深度 {task.verification_depth}
                </span>
                {hasChildren && (
                  <span className="telemetry-subtle">
                    {numberText(task.child_count)} 个子任务 · {numberText(task.open_child_count)} 活动 ·{" "}
                    {numberText(task.pending_absorb_count)} 待吸收
                  </span>
                )}
              </div>
            </div>
          </td>
          <td>
            {task.repos.length ? (
              task.repos.map((repo) => (
                <div key={`${repo.repo}:${repo.branch}`} className="telemetry-repo">
                  <strong>{repo.repo}</strong>
                  <span>
                    {repo.branch} ·{" "}
                    <span title={repo.head_sha ?? undefined}>
                      {repo.head_sha?.slice(0, 12) ?? "SHA 未知"}
                    </span>
                  </span>
                </div>
              ))
            ) : (
              <span className="telemetry-subtle">无挂载仓</span>
            )}
          </td>
          <td>
            <TaskNodes nodes={task.nodes} />
            {task.evidence_summary && (
              <InteractionDetails
                stateKey={`workspace.history.${task.task_id}`}
                className="telemetry-history"
              >
                <summary>历史取证</summary>
                <TaskEvidenceHistory
                  stateKey={`workspace.history.records.${task.task_id}`}
                  summary={task.evidence_summary}
                />
              </InteractionDetails>
            )}
            {task.phase_summary && (
              <div className="telemetry-phase">
                <span className="telemetry-mono">{task.phase_summary.phase_id}</span>{" "}
                {task.phase_summary.title} <Signal value={task.phase_summary.status} />{" "}
                <span className="telemetry-mono">
                  #{task.phase_summary.start_seq}
                  {task.phase_summary.checkpoint_seq != null
                    ? ` → #${task.phase_summary.checkpoint_seq}`
                    : ""}
                </span>
              </div>
            )}
          </td>
          <td className="telemetry-mono">{numberText(task.gap_count)}</td>
          <td className="telemetry-mono" data-tone={task.open_blockers ? "fail" : undefined}>
            {numberText(task.open_blockers)}
          </td>
          <td className="telemetry-mono telemetry-time">{timestamp(task.updated_at)}</td>
        </tr>
        {isExpanded && children.map((child) => row(child, depth + 1))}
        {isExpanded &&
          otherChildren.map((child) => (
            <tr key={child.task_id}>
              <td colSpan={6}>
                <div className="telemetry-tree-cell">
                  {Array.from({ length: depth + 2 }, (_, i) => (
                    <span key={i} className="telemetry-tree-indent" />
                  ))}
                  <div>
                    <a href={taskHref(instanceId, child.task_id)}>{child.title}</a>
                    <span className="telemetry-task-id">{child.task_id}</span>
                  </div>
                  <Signal value={child.status} />
                </div>
              </td>
            </tr>
          ))}
      </Fragment>
    );
  }
  if (!tasks.length) return <Placeholder>当前没有活动任务。</Placeholder>;
  return (
    <TableFrame stateKey={"workspace.active"}>
      <table className="telemetry-table telemetry-workspace-table">
        <thead>
          <tr>
            <th>任务</th>
            <th>挂载仓 / 分支 / SHA</th>
            <th>工作流</th>
            <th>缺口</th>
            <th>阻断</th>
            <th>最近活动</th>
          </tr>
        </thead>
        <tbody>{tree.roots.map((task) => row(task, 0))}</tbody>
      </table>
    </TableFrame>
  );
}

export function Workspace({
  data,
  instanceId,
  live,
}: {
  data: WorkspaceData;
  instanceId: string;
  live: ReturnType<typeof useLive>;
}) {
  const [blueprintOpen, setBlueprintOpen] = useInteractionState("workspace.blueprintOpen", false);
  const [archivedOpen, setArchivedOpen] = useInteractionState("workspace.archivedOpen", false);
  const repos = data.blueprint?.repositories;
  const extensions = data.blueprint?.extensions;
  const configured = extensions
    ? Object.values(extensions).filter((item) => item.status === "configured").length
    : null;
  return (
    <div className="telemetry-page">
      <header className="telemetry-page-heading">
        <div>
          <h1>{data.instance.name}</h1>
          <p className="telemetry-mono">
            {instanceId} · {data.instance.kit_version ?? "版本未知"}
          </p>
        </div>
        <a className="control" href={costHref(instanceId)}>
          成本分析 ↗
        </a>
      </header>
      <Disclosure
        label="配置与健康"
        panel="blueprint"
        open={blueprintOpen}
        onToggle={() => setBlueprintOpen((open) => !open)}
        summary={
          <div className="telemetry-config-summary">
            <HealthSummary health={data.health} root={data.instance.root} />
            <span className="telemetry-subtle">
              登记仓 {numberText(repos?.length)} · 已配置扩展 {numberText(configured)}
            </span>
          </div>
        }
      >
        <Blueprint instanceId={instanceId} root={data.instance.root} live={live} />
      </Disclosure>
      <AttentionBar attention={data.attention} instanceId={instanceId} />
      <section className="telemetry-panel">
        <header className="telemetry-section-heading">
          <h2>
            活动任务{" "}
            <span className="telemetry-mono telemetry-subtle">{numberText(data.active_tasks?.length)}</span>
          </h2>
          <FreshnessNote freshness={data.freshness} />
        </header>
        {data.active_tasks == null ? (
          <Placeholder>活动任务暂不可用</Placeholder>
        ) : (
          <ActiveTable tasks={data.active_tasks} instanceId={instanceId} />
        )}
      </section>
      <Disclosure
        label="归档账本"
        open={archivedOpen}
        onToggle={() => setArchivedOpen((open) => !open)}
        summary={
          <span className="telemetry-mono telemetry-subtle">{numberText(data.archived_count)} 条</span>
        }
      >
        <Archived instanceId={instanceId} live={live} />
      </Disclosure>
    </div>
  );
}
