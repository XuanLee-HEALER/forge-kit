import { ArrowUpRight, Bell, FolderGit2, Search } from "lucide-preact";
import { useState } from "preact/hooks";
import { instanceApi, taskHref, useResource } from "../client";
import { Empty, GoIcon, ResourceView, Section, StageRail, State, taskStatus, timestamp } from "../components";
import type { Attention, Overview, TaskStatus } from "../contracts";
import type { ModuleProps } from "../registry/types";

const useOverview = (instanceId: string, revision: number) =>
  useResource<Overview>(`${instanceApi(instanceId)}/overview`, revision, true);

const attentionLabels: Record<Attention["kind"], string> = {
  runbook: "发版单",
  fast_track: "快轨",
  blocker: "阻断项",
  spec_drift: "规格漂移",
  release: "发布批次",
};

export function AttentionQueue({ instanceId, revision }: ModuleProps) {
  const { resource, retry } = useOverview(instanceId, revision);
  return (
    <ResourceView resource={resource} retry={retry}>
      {({ attention }) =>
        attention.length > 0 && (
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
        )
      }
    </ResourceView>
  );
}

export function ActiveTasksGrid({ instanceId, revision }: ModuleProps) {
  const { resource, retry } = useOverview(instanceId, revision);
  return (
    <ResourceView resource={resource} retry={retry}>
      {({ active_tasks }) => (
        <Section title="活动任务" label={<span class="count">{active_tasks.length}</span>}>
          {active_tasks.length === 0 ? (
            <Empty>当前没有活动任务。</Empty>
          ) : (
            <ul class="task-grid">
              {active_tasks.map((task) => (
                <li key={task.task_id}>
                  <article class="task-card">
                    <div class="task-card-heading">
                      <FolderGit2 size={20} aria-hidden="true" />
                      <div>
                        <div class="task-id mono">{task.task_id}</div>
                        <h3>
                          <a href={taskHref(instanceId, task.task_id)}>{task.title}</a>
                        </h3>
                      </div>
                      <State state={task.status} />
                    </div>
                    <StageRail stages={task.stages} />
                    <footer>
                      <span class={task.gap_count > 0 ? "gap-count" : "muted"}>{task.gap_count} 项缺口</span>
                      <span>
                        终点 <code>{task.endpoint}</code>
                      </span>
                      <span>
                        验证深度 <code>{task.verification_depth}</code>
                      </span>
                      <span>
                        最后活动 <time>{timestamp(task.updated_at)}</time>
                      </span>
                      <a
                        class="icon-control"
                        href={taskHref(instanceId, task.task_id)}
                        aria-label={`查看任务 ${task.title}`}
                      >
                        <GoIcon />
                      </a>
                    </footer>
                  </article>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
    </ResourceView>
  );
}

export function ArchivedTasksTable({ instanceId, revision }: ModuleProps) {
  const { resource, retry } = useOverview(instanceId, revision);
  const [status, setStatus] = useState<TaskStatus | "">("");
  const [query, setQuery] = useState("");
  return (
    <ResourceView resource={resource} retry={retry}>
      {({ archived_tasks }) => {
        const needle = query.trim().toLowerCase();
        const rows = archived_tasks.filter(
          (task) =>
            (!status || task.status === status) &&
            `${task.task_id} ${task.title}`.toLowerCase().includes(needle),
        );
        return (
          <Section title="归档任务" label={<span class="count">{archived_tasks.length}</span>}>
            <div class="filters">
              <label class="control search">
                <Search size={16} aria-hidden="true" />
                <input
                  type="search"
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
            {rows.length === 0 ? (
              <Empty>
                {archived_tasks.length === 0 ? "当前没有保留的归档任务。" : "没有符合筛选条件的任务。"}
              </Empty>
            ) : (
              <div class="table-scroll">
                <table class="table data-table">
                  <thead>
                    <tr>
                      <th>任务</th>
                      <th>状态</th>
                      <th>终点</th>
                      <th>结束时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((task) => (
                      <tr key={task.task_id}>
                        <td>
                          <a href={taskHref(instanceId, task.task_id)}>
                            <strong>{task.title}</strong>
                            <span class="mono">{task.task_id}</span>
                          </a>
                        </td>
                        <td>
                          <State state={task.status} />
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
      }}
    </ResourceView>
  );
}
