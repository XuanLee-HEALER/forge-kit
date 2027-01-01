import { InteractionRegion } from "../interaction-state";
import { InteractionDetails, useInteractionState } from "../interaction-state";
import { Fragment, type ReactNode } from "react";
import { ArrowUpRight, Bell, Search } from "../icons";
import { useId } from "react";
import { taskHref } from "../client";
import { Empty, GoIcon, Section, StageRail, State, taskStatus, timestamp } from "../components";
import type { Attention, OverviewTask, TaskStatus } from "../contracts";
import type { ModuleProps } from "../registry/types";
import { ArchiveEvidenceHistory, ClosureNote, TaskEvidenceHistory } from "./evidence-history";
import {
  type ActiveTask,
  type ArchivedTask,
  taskForest,
  TaskTreeToggle,
  toggleTaskId,
  useTaskTreeExpansion,
} from "./task-tree";

const attentionLabels: Record<Attention["kind"], string> = {
  runbook: "发版单",
  fast_track: "快轨",
  blocker: "阻断项",
  spec_drift: "规格漂移",
  release: "发布批次",
};

function TaskParentReference({
  task,
  nested,
  instanceId,
  known,
}: {
  task: OverviewTask;
  nested: boolean;
  instanceId: string;
  known: ReadonlySet<string>;
}) {
  const parent = task.parent_task_id;
  if (!parent) return null;
  return (
    <span className={nested ? "visually-hidden" : "task-parent-reference"}>
      子任务 · 父{" "}
      {known.has(parent) && !nested ? (
        <a href={taskHref(instanceId, parent)}>
          <code>{parent}</code>
        </a>
      ) : (
        <code>{parent}</code>
      )}
    </span>
  );
}

/** Render the current instance's queue from the snapshot shared by the cockpit. */
export function AttentionQueue({ instanceId, overview }: ModuleProps) {
  const attention = overview?.attention;
  if (!attention?.length) return null;
  return (
    <section className="attention-panel">
      <header className="section-heading">
        <h2>
          <Bell size={19} aria-hidden="true" />
          待办队列
        </h2>
        <span className="count">{attention.length}</span>
      </header>
      <ul>
        {attention.map((item) => (
          <li key={`${item.kind}/${item.id}/${item.task_id ?? ""}`}>
            {item.task_id ? (
              <a className="attention-row" href={taskHref(instanceId, item.task_id)}>
                <span className="attention-kind">{attentionLabels[item.kind]}</span>
                <strong>{item.title || item.id}</strong>
                <span className="mono attention-id">{item.id}</span>
                <ArrowUpRight size={16} aria-hidden="true" />
              </a>
            ) : (
              <InteractionDetails stateKey={`cockpit.attention.${item.kind}.${item.id}`}>
                <summary className="attention-row">
                  <span className="attention-kind">{attentionLabels[item.kind]}</span>
                  <strong>{item.title || item.id}</strong>
                  <span className="mono attention-id">{item.id}</span>
                </summary>
                <div className="attention-detail">
                  <code>{item.id}</code>
                  <State state={item.status} />
                  <time>{timestamp(item.ts)}</time>
                </div>
              </InteractionDetails>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function ActiveTaskCard({
  task,
  nested = false,
  instanceId,
  known,
  toggle,
}: {
  task: ActiveTask;
  nested?: boolean;
  instanceId: string;
  known: ReadonlySet<string>;
  toggle?: ReactNode;
}) {
  return (
    <article className="task-card">
      <div className="task-card-heading">
        <div>
          <div className="task-id mono">{task.task_id}</div>
          <h3>
            <a href={taskHref(instanceId, task.task_id)}>{task.title}</a>
          </h3>
          <TaskParentReference {...{ task, nested, instanceId, known }} />
          {toggle}
        </div>
        <div className="task-card-actions">
          <State state={task.status} />
          <a
            className="icon-control"
            href={taskHref(instanceId, task.task_id)}
            aria-label={`查看任务 ${task.title}`}
          >
            <GoIcon />
          </a>
        </div>
      </div>
      <StageRail stages={task.stages} />
      <footer>
        <InteractionRegion
          stateKey={JSON.stringify(["cockpit.card", task.task_id])}
          className="task-card-meta mono"
          tabIndex={0}
          role="region"
          aria-label="任务摘要"
        >
          <span className={task.gap_count > 0 ? "gap-count" : "muted"}>{task.gap_count} 项缺口</span>
          <span>
            终点 <code>{task.endpoint}</code>
          </span>
          <span>
            <span className="meta-label-detail">验证深度 </span>
            <code>{task.verification_depth}</code>
          </span>
          <span>
            <span className="meta-label-detail">最后活动 </span>
            <time title={task.updated_at}>{timestamp(task.updated_at)}</time>
          </span>
        </InteractionRegion>
      </footer>
      {task.evidence_summary && (
        <TaskEvidenceHistory
          stateKey={`cockpit.history.records.${task.task_id}`}
          summary={task.evidence_summary}
        />
      )}
    </article>
  );
}

type ActiveTree = ReturnType<typeof taskForest>["active"][number];

function ActiveTaskTree({
  tree,
  instanceId,
  known,
}: {
  tree: ActiveTree;
  instanceId: string;
  known: ReadonlySet<string>;
}) {
  const { task, children } = tree;
  const { expanded, toggle } = useTaskTreeExpansion();
  const controls = useId();
  const open = expanded.has(task.task_id);
  return (
    <li>
      <ActiveTaskCard
        {...{ task, instanceId, known }}
        toggle={
          children.length > 0 && (
            <TaskTreeToggle
              {...{ task, open, controls }}
              active
              count={task.child_count}
              onToggle={() => toggle(task.task_id)}
            />
          )
        }
      />
      {children.length > 0 && (
        <ul className="task-tree-children" id={controls} hidden={!open}>
          {open &&
            children.map((child) => (
              <li className="nested-task" key={child.task.task_id}>
                {child.source === "active" ? (
                  <ActiveTaskCard task={child.task} nested {...{ instanceId, known }} />
                ) : (
                  <EndedChildTask task={child.task} {...{ instanceId, known }} />
                )}
              </li>
            ))}
        </ul>
      )}
    </li>
  );
}

/** Render the current snapshot's active roots and their entire families. */
export function ActiveTasksGrid({ instanceId, overview }: ModuleProps) {
  if (!overview) return null;
  const { active, known } = taskForest(overview);
  return (
    <Section title="活动任务" label={<span className="count">{active.length}</span>}>
      {active.length === 0 ? (
        <Empty>当前没有活动任务。</Empty>
      ) : (
        <ul className="task-grid">
          {active.map((tree) => (
            <ActiveTaskTree key={tree.task.task_id} {...{ tree, instanceId, known }} />
          ))}
        </ul>
      )}
    </Section>
  );
}

type ArchivedTree = ReturnType<typeof taskForest>["archived"][number];

function matches(task: OverviewTask, needle: string) {
  return `${task.task_id} ${task.title}`.toLowerCase().includes(needle);
}

/** Filter on root status, then retain either whole families or only matching children. */
function searchArchives(archived: ArchivedTree[], status: TaskStatus | "", needle: string) {
  const matchesByTree = [];
  for (const tree of archived) {
    if (status && tree.task.status !== status) continue;
    const hits = needle ? tree.children.filter(({ task }) => matches(task, needle)) : [];
    if (!needle || hits.length || matches(tree.task, needle)) matchesByTree.push({ tree, hits });
  }
  return matchesByTree;
}

function ArchiveTaskLink({ task, instanceId }: { task: OverviewTask; instanceId: string }) {
  return (
    <a className="archive-task-link" href={taskHref(instanceId, task.task_id)}>
      <strong>{task.title}</strong>
      <span className="mono">{task.task_id}</span>
    </a>
  );
}

function ArchiveTaskStatus({ task }: { task: ArchivedTask }) {
  return (
    <>
      <State state={task.status} />
      {task.readiness && <State state={task.readiness.state} />}
    </>
  );
}

function ArchiveTaskEvidence({ task }: { task: ArchivedTask }) {
  return (
    <>
      {task.evidence_summary && (
        <ArchiveEvidenceHistory
          stateKey={`cockpit.archive.history.${task.task_id}`}
          summary={task.evidence_summary}
        />
      )}
      {task.closure && <ClosureNote closure={task.closure} />}
    </>
  );
}

function EndedChildTask({
  task,
  instanceId,
  known,
}: {
  task: ArchivedTask;
  instanceId: string;
  known: ReadonlySet<string>;
}) {
  return (
    <article className="task-card ended-child-task">
      <div>
        <h3>
          <a href={taskHref(instanceId, task.task_id)}>{task.title}</a>
        </h3>
        <a className="task-id mono" href={taskHref(instanceId, task.task_id)}>
          {task.task_id}
        </a>
        <TaskParentReference nested={false} {...{ task, instanceId, known }} />
      </div>
      <div className="ended-child-status">
        <ArchiveTaskStatus task={task} />
      </div>
      <div className="ended-child-history">
        <ArchiveTaskEvidence task={task} />
      </div>
      <footer className="mono">
        <span>
          终点 <code>{task.endpoint}</code>
        </span>
        <span>
          结束时间 <time>{timestamp(task.closed_at)}</time>
        </span>
      </footer>
    </article>
  );
}

function ArchiveTaskRow({
  task,
  nested = false,
  instanceId,
  known,
  toggle,
}: {
  task: ArchivedTask;
  nested?: boolean;
  instanceId: string;
  known: ReadonlySet<string>;
  toggle?: ReactNode;
}) {
  return (
    <tr className={nested ? "nested-task" : undefined}>
      <td>
        <ArchiveTaskLink {...{ task, instanceId }} />
        <TaskParentReference {...{ task, nested, instanceId, known }} />
        {toggle}
      </td>
      <td>
        <ArchiveTaskStatus task={task} />
      </td>
      <td>
        <ArchiveTaskEvidence task={task} />
      </td>
      <td>
        <code>{task.endpoint}</code>
      </td>
      <td>
        <time>{timestamp(task.closed_at)}</time>
      </td>
    </tr>
  );
}

function ArchiveTaskTree({
  tree,
  hits,
  collapsedHits,
  toggleHit,
  instanceId,
  known,
}: ReturnType<typeof searchArchives>[number] & {
  collapsedHits: ReadonlySet<string>;
  toggleHit: (id: string) => void;
  instanceId: string;
  known: ReadonlySet<string>;
}) {
  const { task, children } = tree;
  const controls = useId();
  const { expanded, toggle } = useTaskTreeExpansion();
  const hasHits = hits.length > 0;
  const open = hasHits ? !collapsedHits.has(task.task_id) : expanded.has(task.task_id);
  return (
    <Fragment>
      <tbody>
        <ArchiveTaskRow
          {...{ task, instanceId, known }}
          toggle={
            children.length > 0 && (
              <TaskTreeToggle
                {...{ task, open, controls }}
                count={children.length}
                onToggle={() => (hasHits ? toggleHit : toggle)(task.task_id)}
              />
            )
          }
        />
      </tbody>
      {children.length > 0 && (
        <tbody className="task-tree-children" id={controls} hidden={!open}>
          {open &&
            (hasHits ? hits : children).map(({ task }) => (
              <ArchiveTaskRow key={task.task_id} nested {...{ task, instanceId, known }} />
            ))}
        </tbody>
      )}
    </Fragment>
  );
}

/** Filter archives locally within the current instance snapshot. */
export function ArchivedTasksTable({ instanceId, overview }: ModuleProps) {
  const [status, setStatus] = useInteractionState<TaskStatus | "">("cockpit.archive.status", "");
  const [query, setQuery] = useInteractionState("cockpit.archive.query", "");
  const [collapsedHits, setCollapsedHits] = useInteractionState<ReadonlySet<string>>(
    "cockpit.archive.collapsed",
    () => new Set(),
  );
  if (!overview) return null;
  const { archived, known } = taskForest(overview);
  const needle = query.trim().toLowerCase();
  const rows = searchArchives(archived, status, needle);
  const toggleHit = (id: string) => setCollapsedHits((current) => toggleTaskId(current, id));
  return (
    <Section
      title="归档任务"
      label={<span className="count">{archived.length}</span>}
      actions={
        <div className="filters archive-filters">
          <label className="control search">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              data-main-search
              placeholder="搜索任务 ID 或标题"
              aria-label="搜索归档任务"
              value={query}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value.trim().toLowerCase() !== needle) setCollapsedHits(new Set());
                setQuery(value);
              }}
            />
          </label>
          <select
            className="control"
            aria-label="归档状态"
            value={status}
            onChange={(event) => setStatus(event.currentTarget.value as TaskStatus | "")}
          >
            <option value="">全部状态</option>
            <option value="CLOSED">{taskStatus.CLOSED}</option>
            <option value="CANCELLED">{taskStatus.CANCELLED}</option>
            <option value="ABANDONED">{taskStatus.ABANDONED}</option>
          </select>
        </div>
      }
    >
      {rows.length === 0 ? (
        <Empty>{archived.length === 0 ? "当前没有保留的归档任务。" : "没有符合筛选条件的任务。"}</Empty>
      ) : (
        <InteractionRegion
          stateKey={"cockpit.archive"}
          className="table-scroll"
          role="region"
          aria-label="归档任务表格"
          tabIndex={0}
        >
          <table className="table data-table archive-task-table">
            <thead>
              <tr>
                <th>任务</th>
                <th>状态</th>
                <th>历史取证</th>
                <th>终点</th>
                <th>结束时间</th>
              </tr>
            </thead>
            {rows.map((row) => (
              <ArchiveTaskTree
                key={row.tree.task.task_id}
                {...{ ...row, collapsedHits, toggleHit, instanceId, known }}
              />
            ))}
          </table>
        </InteractionRegion>
      )}
    </Section>
  );
}
