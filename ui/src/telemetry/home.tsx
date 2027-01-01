import { useContext } from "react";
import { instanceHref, SnapshotContext, taskHref } from "../client";
import { timestamp } from "../components";
import { useRetainInteractionPositions } from "../interaction-state";
import {
  diagnosticText,
  FreshnessNote,
  HealthSummary,
  numberText,
  Placeholder,
  TableFrame,
  TaskNodes,
} from "./shared";
import type { HomeData, HomeInstance } from "./types";

function InstanceMatrix({ instance, stateKey }: { instance: HomeInstance; stateKey: string }) {
  return (
    <section className="telemetry-panel telemetry-instance">
      <header className="telemetry-instance-heading">
        <div>
          <h2>
            <a href={instanceHref(instance.id)}>
              {instance.name}
              <span className="telemetry-link-arrow" aria-hidden="true">
                ↗
              </span>
            </a>
          </h2>
          <span className="telemetry-subtle telemetry-mono">
            {instance.id} · {instance.kit_version ?? "版本未知"}
          </span>
        </div>
        <div className="telemetry-instance-count">
          <span>
            活动任务 <b className="telemetry-mono">{numberText(instance.active_task_count)}</b>
          </span>
          <span>
            已归档 <b className="telemetry-mono">{numberText(instance.archived_count)}</b>
          </span>
        </div>
      </header>
      <div className="telemetry-instance-health">
        <HealthSummary health={instance.health} root={instance.root} />
        <FreshnessNote freshness={instance.freshness} />
      </div>
      {instance.active_tasks == null ? (
        <Placeholder>
          {instance.online === false ? "工作台离线" : "工作台暂不可用"} ·{" "}
          {diagnosticText(instance.root, instance.health.top_issue?.message ?? "等待数据刷新")}
        </Placeholder>
      ) : instance.active_tasks.length === 0 ? (
        <Placeholder>暂无活动任务</Placeholder>
      ) : (
        <TableFrame key={stateKey} stateKey={stateKey}>
          <table className="telemetry-table telemetry-home-table">
            <thead>
              <tr>
                <th>任务</th>
                <th>工作流</th>
                <th>缺口</th>
                <th>阻断</th>
                <th>最近活动</th>
              </tr>
            </thead>
            <tbody>
              {instance.active_tasks.map((task) => (
                <tr key={task.task_id}>
                  <td>
                    <a className="telemetry-task-title" href={taskHref(instance.id, task.task_id)}>
                      {task.title}
                    </a>
                    <span className="telemetry-task-id">{task.task_id}</span>
                  </td>
                  <td>
                    <TaskNodes nodes={task.nodes} />
                  </td>
                  <td className="telemetry-mono">{numberText(task.gap_count)}</td>
                  <td className="telemetry-mono" data-tone={task.open_blockers ? "fail" : undefined}>
                    {numberText(task.open_blockers)}
                  </td>
                  <td className="telemetry-mono telemetry-time">{timestamp(task.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableFrame>
      )}
    </section>
  );
}

export function Home({ data }: { data: HomeData }) {
  const client = useContext(SnapshotContext);
  const rows = data.instances.map((instance) => ({
    instance,
    stateKey: JSON.stringify([
      "home.tasks",
      instance.id,
      instance.binding,
      instance.online,
      client?.homeRowVersion(instance.id),
    ]),
  }));
  useRetainInteractionPositions(
    rows.filter(({ instance }) => instance.online === true).map((row) => row.stateKey),
  );
  return (
    <div className="telemetry-page">
      <header className="telemetry-page-heading">
        <div>
          <h1>工作台总览</h1>
          <p>全局健康状态与活动任务</p>
        </div>
        <span className="telemetry-page-stat">
          <b>{data.instances.length}</b> 已登记工作台
        </span>
      </header>
      {data.instances.length === 0 ? (
        <div className="telemetry-panel">
          <Placeholder>
            <strong>暂无登记工作台</strong>
            <br />
            在工作台目录运行 <code>forge ui register</code>。
          </Placeholder>
        </div>
      ) : (
        <div className="telemetry-matrix">
          {rows.map(({ instance, stateKey }) => (
            <InstanceMatrix key={instance.id} instance={instance} stateKey={stateKey} />
          ))}
        </div>
      )}
    </div>
  );
}
