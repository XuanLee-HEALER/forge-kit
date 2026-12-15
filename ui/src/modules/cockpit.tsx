import { ArrowUpRight, Bell, Search } from "lucide-preact";
import { useState } from "preact/hooks";
import { taskHref } from "../client";
import { Empty, GoIcon, Section, StageRail, State, taskStatus, timestamp } from "../components";
import type { Attention, Overview, OverviewTask, TaskStatus } from "../contracts";
import type { ModuleProps } from "../registry/types";
import { ArchiveEvidenceHistory, ClosureNote, TaskEvidenceHistory } from "./evidence-history";

const attentionLabels: Record<Attention["kind"], string> = {
  runbook: "发版单",
  fast_track: "快轨",
  blocker: "阻断项",
  spec_drift: "规格漂移",
  release: "发布批次",
};

/** Group only the selected table's visible rows and keep siblings in snapshot order. */
function orderedRows<T extends OverviewTask>(tasks: T[]) {
  const visible = new Set(tasks.map(({ task_id }) => task_id));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const task of tasks) {
    const parent = task.parent_task_id;
    if (parent && visible.has(parent)) {
      const siblings = children.get(parent);
      if (siblings) siblings.push(task);
      else children.set(parent, [task]);
    } else {
      roots.push(task);
    }
  }
  return roots.flatMap((task) => [
    { task, nested: false },
    ...(children.get(task.task_id) ?? []).map((child) => ({ task: child, nested: true })),
  ]);
}

function knownTaskIds(overview: Overview) {
  const ids = new Set<string>();
  for (const task of overview.active_tasks) ids.add(task.task_id);
  for (const task of overview.archived_tasks) ids.add(task.task_id);
  return ids;
}

function TaskRelations({
  task,
  nested,
  instanceId,
  known,
}: {
  task: OverviewTask;
  nested: boolean;
  instanceId: string;
  known: Set<string>;
}) {
  const parent = task.parent_task_id;
  return (
    <>
      {parent && (
        <span class={nested ? "visually-hidden" : "task-parent-reference"}>
          子任务 · 父{" "}
          {known.has(parent) && !nested ? (
            <a href={taskHref(instanceId, parent)}>
              <code>{parent}</code>
            </a>
          ) : (
            <code>{parent}</code>
          )}
        </span>
      )}
      {task.child_count > 0 && (
        <span class="task-child-counts">
          <span>{task.child_count} 个子任务</span>
          <span>{task.open_child_count} 活动</span>
          <span data-pending={task.pending_absorb_count > 0}>{task.pending_absorb_count} 待吸收</span>
        </span>
      )}
    </>
  );
}

/** Render the current instance's queue from the snapshot shared by the cockpit. */
export function AttentionQueue({ instanceId, overview }: ModuleProps) {
  const attention = overview?.attention;
  if (!attention?.length) return null;
  return (
    <section class="attention-panel">
      <header class="section-heading">
        <h2>
          <Bell size={19} aria-hidden="true" />
          待办队列
        </h2>
        <span class="count">{attention.length}</span>
      </header>
      <ul>
        {attention.map((item) => (
          <li key={`${item.kind}/${item.id}/${item.task_id ?? ""}`}>
            {item.task_id ? (
              <a class="attention-row" href={taskHref(instanceId, item.task_id)}>
                <span class="attention-kind">{attentionLabels[item.kind]}</span>
                <strong>{item.title || item.id}</strong>
                <span class="mono attention-id">{item.id}</span>
                <ArrowUpRight size={16} aria-hidden="true" />
              </a>
            ) : (
              <details>
                <summary class="attention-row">
                  <span class="attention-kind">{attentionLabels[item.kind]}</span>
                  <strong>{item.title || item.id}</strong>
                  <span class="mono attention-id">{item.id}</span>
                </summary>
                <div class="attention-detail">
                  <code>{item.id}</code>
                  <State state={item.status} />
                  <time>{timestamp(item.ts)}</time>
                </div>
              </details>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Render active tasks from the current instance snapshot. */
export function ActiveTasksGrid({ instanceId, overview }: ModuleProps) {
  if (!overview) return null;
  const { active_tasks } = overview;
  const known = knownTaskIds(overview);
  return (
    <Section title="活动任务" label={<span class="count">{active_tasks.length}</span>}>
      {active_tasks.length === 0 ? (
        <Empty>当前没有活动任务。</Empty>
      ) : (
        <ul class="task-grid">
          {orderedRows(active_tasks).map(({ task, nested }) => (
            <li key={task.task_id} class={nested ? "nested-task" : undefined}>
              <article class="task-card">
                <div class="task-card-heading">
                  <div>
                    <div class="task-id mono">{task.task_id}</div>
                    <h3>
                      <a href={taskHref(instanceId, task.task_id)}>{task.title}</a>
                    </h3>
                    <TaskRelations {...{ task, nested, instanceId, known }} />
                  </div>
                  <div class="task-card-actions">
                    <State state={task.status} />
                    <a
                      class="icon-control"
                      href={taskHref(instanceId, task.task_id)}
                      aria-label={`查看任务 ${task.title}`}
                    >
                      <GoIcon />
                    </a>
                  </div>
                </div>
                <StageRail stages={task.stages} />
                <footer>
                  <div class="task-card-meta mono" tabIndex={0} role="region" aria-label="任务摘要">
                    <span class={task.gap_count > 0 ? "gap-count" : "muted"}>{task.gap_count} 项缺口</span>
                    <span>
                      终点 <code>{task.endpoint}</code>
                    </span>
                    <span>
                      <span class="meta-label-detail">验证深度 </span>
                      <code>{task.verification_depth}</code>
                    </span>
                    <span>
                      <span class="meta-label-detail">最后活动 </span>
                      <time title={task.updated_at}>{timestamp(task.updated_at)}</time>
                    </span>
                  </div>
                </footer>
                {task.evidence_summary && <TaskEvidenceHistory summary={task.evidence_summary} />}
              </article>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Filter archives locally within the current instance snapshot. */
export function ArchivedTasksTable({ instanceId, overview }: ModuleProps) {
  const [status, setStatus] = useState<TaskStatus | "">("");
  const [query, setQuery] = useState("");
  if (!overview) return null;
  const { archived_tasks } = overview;
  const needle = query.trim().toLowerCase();
  const rows = archived_tasks.filter(
    (task) =>
      (!status || task.status === status) && `${task.task_id} ${task.title}`.toLowerCase().includes(needle),
  );
  const known = knownTaskIds(overview);
  return (
    <Section
      title="归档任务"
      label={<span class="count">{archived_tasks.length}</span>}
      actions={
        <div class="filters archive-filters">
          <label class="control search">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              data-main-search
              placeholder="搜索任务 ID 或标题"
              aria-label="搜索归档任务"
              value={query}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
          <select
            class="control"
            aria-label="归档状态"
            value={status}
            onChange={(event) => setStatus(event.currentTarget.value as TaskStatus | "")}
          >
            <option value="">全部状态</option>
            <option value="CLOSED">{taskStatus.CLOSED}</option>
            <option value="CANCELLED">{taskStatus.CANCELLED}</option>
          </select>
        </div>
      }
    >
      {rows.length === 0 ? (
        <Empty>{archived_tasks.length === 0 ? "当前没有保留的归档任务。" : "没有符合筛选条件的任务。"}</Empty>
      ) : (
        <div class="table-scroll" role="region" aria-label="归档任务表格" tabIndex={0}>
          <table class="table data-table archive-task-table">
            <thead>
              <tr>
                <th>任务</th>
                <th>状态</th>
                <th>历史取证</th>
                <th>终点</th>
                <th>结束时间</th>
              </tr>
            </thead>
            <tbody>
              {orderedRows(rows).map(({ task, nested }) => (
                <tr key={task.task_id} class={nested ? "nested-task" : undefined}>
                  <td>
                    <a class="archive-task-link" href={taskHref(instanceId, task.task_id)}>
                      <strong>{task.title}</strong>
                      <span class="mono">{task.task_id}</span>
                    </a>
                    <TaskRelations {...{ task, nested, instanceId, known }} />
                  </td>
                  <td>
                    <State state={task.status} />
                    {task.readiness && <State state={task.readiness.state} />}
                    {task.closure && <ClosureNote closure={task.closure} />}
                  </td>
                  <td>
                    {task.evidence_summary && <ArchiveEvidenceHistory summary={task.evidence_summary} />}
                  </td>
                  <td>
                    <code>{task.endpoint}</code>
                  </td>
                  <td>
                    <time>{timestamp(task.closed_at)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
