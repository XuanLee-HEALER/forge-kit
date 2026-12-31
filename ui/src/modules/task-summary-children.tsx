import { taskHref } from "../client";
import { GoIcon, Section, State } from "../components";
import type { ChildTask } from "../contracts";
import type { ModuleProps } from "../registry/types";

function ChildDisposition({ child }: { child: ChildTask }) {
  const groups = [
    { label: "已吸收", repos: child.absorbed, state: "absorbed" },
    { label: "已丢弃", repos: child.discarded, state: "discarded" },
    {
      label: child.status === "CLOSED" ? "待吸收" : "仓库范围",
      repos: child.pending,
      state: child.status === "CLOSED" ? "pending" : "scope",
    },
  ];
  return (
    <div className="child-dispositions">
      {groups
        .filter(({ repos }) => repos.length > 0)
        .map(({ label, repos, state }) => (
          <span className="child-disposition" data-disposition={state} key={state}>
            {label} <code>{repos.join("、")}</code>
          </span>
        ))}
      {child.pending_without_repos && (
        <span className="child-disposition" data-disposition="pending">
          无仓待处理
        </span>
      )}
    </div>
  );
}

/** Show every direct child and its ledger dispositions from the loaded task detail. */
export function ChildrenOverview({ instanceId, task }: Pick<ModuleProps, "instanceId" | "task">) {
  if (!task?.children?.length) return null;
  return (
    <Section title="子任务" label={<span className="count">{task.children.length}</span>}>
      <ul className="child-task-list">
        {task.children.map((child) => (
          <li key={child.task_id}>
            <a className="child-task-link" href={taskHref(instanceId, child.task_id)}>
              <GoIcon />
              <span>
                <strong>{child.title}</strong>
                <code>{child.task_id}</code>
              </span>
            </a>
            <State state={child.status} />
            <ChildDisposition child={child} />
          </li>
        ))}
      </ul>
    </Section>
  );
}
