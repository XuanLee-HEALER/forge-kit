import { instanceApi, taskHref, useResource } from "../client";
import { ResourceView, State, taskStatus, timestamp } from "../components";
import { useInteractionPosition, useInteractionState } from "../interaction-state";
import { ArchiveEvidenceHistory, ClosureNote } from "../modules/evidence-history";
import type { useLive } from "../realtime";
import { FreshnessNote, numberText, Placeholder, Signal, TableFrame } from "./shared";
import type { ArchivedData } from "./types";

const statuses = ["CLOSED", "CANCELLED", "ABANDONED"] as const;
const pageSize = 20;

export function Archived({ instanceId, live }: { instanceId: string; live: ReturnType<typeof useLive> }) {
  const queryFocus = useInteractionPosition<HTMLInputElement>("archive.query", "focus");
  const statusFocus = useInteractionPosition<HTMLSelectElement>("archive.status", "focus");
  const [query, setQuery] = useInteractionState("archive.query", "");
  const [status, setStatus] = useInteractionState("archive.status", "");
  const [cursors, setCursors] = useInteractionState("archive.cursors", [0]);
  const cursor = cursors[cursors.length - 1];
  const params = new URLSearchParams({ limit: String(pageSize), cursor: String(cursor) });
  if (query.trim()) params.set("q", query.trim());
  if (status) params.set("status", status);
  const read = useResource<ArchivedData>(
    `${instanceApi(instanceId)}/archived?${params}`,
    live.revision(["ledger.milestone", "instance.health"]),
    live.completion("archived"),
  );
  return (
    <div>
      <div className="telemetry-filters">
        <label>
          搜索归档
          <input
            ref={queryFocus}
            type="search"
            data-main-search
            aria-label="搜索归档任务"
            placeholder="搜索任务 ID 或标题"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setCursors([0]);
            }}
          />
        </label>
        <label>
          状态
          <select
            ref={statusFocus}
            aria-label="归档状态"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setCursors([0]);
            }}
          >
            <option value="">全部状态</option>
            {statuses.map((value) => (
              <option key={value} value={value}>
                {taskStatus[value]} ({value})
              </option>
            ))}
          </select>
        </label>
      </div>
      <ResourceView {...read}>
        {(data) => (
          <>
            <div className="telemetry-archive-meta">
              <span>
                匹配任务 <b className="telemetry-mono">{numberText(data.total)}</b>
              </span>
              <FreshnessNote freshness={data.freshness} />
            </div>
            {data.archived_tasks.length === 0 ? (
              <Placeholder>没有符合筛选条件的任务。</Placeholder>
            ) : (
              <TableFrame stateKey={"workspace.archived"}>
                <table className="telemetry-table">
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
                    {data.archived_tasks.map((task) => (
                      <tr key={task.task_id}>
                        <td>
                          <a className="telemetry-task-title" href={taskHref(instanceId, task.task_id)}>
                            {task.title}
                          </a>
                          <span className="telemetry-task-id">{task.task_id}</span>
                          {task.parent && (
                            <a className="telemetry-subtle" href={taskHref(instanceId, task.parent.task_id)}>
                              父任务 {task.parent.task_id}
                            </a>
                          )}
                        </td>
                        <td>
                          <State state={task.status} />
                          {task.readiness && <Signal value={task.readiness.state} />}
                        </td>
                        <td>
                          {" "}
                          {task.evidence_summary ? (
                            <ArchiveEvidenceHistory
                              stateKey={`archived.archive.history.${task.task_id}`}
                              summary={task.evidence_summary}
                            />
                          ) : (
                            "历史取证未知"
                          )}{" "}
                          {task.closure ? (
                            <ClosureNote closure={task.closure} />
                          ) : task.closure_summary ? (
                            <ClosureNote closure={task.closure_summary} />
                          ) : null}
                        </td>
                        <td className="telemetry-mono">{task.endpoint}</td>
                        <td className="telemetry-mono">{timestamp(task.closed_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableFrame>
            )}
            <div className="telemetry-pagination">
              <span className="telemetry-mono">
                {data.archived_tasks.length ? cursor + 1 : 0}–{cursor + data.archived_tasks.length} /{" "}
                {numberText(data.total)}
              </span>
              <div>
                <button
                  type="button"
                  className="control"
                  disabled={cursors.length === 1}
                  onClick={() => setCursors((previous) => previous.slice(0, -1))}
                >
                  上一页
                </button>
                <button
                  type="button"
                  className="control"
                  disabled={data.next_cursor == null}
                  onClick={() => {
                    if (data.next_cursor != null) setCursors((previous) => [...previous, data.next_cursor!]);
                  }}
                >
                  下一页
                </button>
              </div>
            </div>
          </>
        )}
      </ResourceView>
    </div>
  );
}
