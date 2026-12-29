import { summarizeChildren } from "../../ledger/child-facts/children";
import type { ReadLedger } from "./ledger-reader";
import type { TaskRecord } from "../../ledger/base/types";
import { relative, resolve } from "node:path";
import { storedTaskRepos } from "./closed-task";

/** Keep archived relationship scopes lexical even when a stored repository path no longer resolves. */
function taskChildren(ledger: ReadLedger, parent: TaskRecord) {
  return summarizeChildren(ledger, parent.task_id, (child, close) =>
    parent.status === "CLOSED" || child.status === "CLOSED"
      ? {
          repos: storedTaskRepos(ledger, child.task_id, close).map(({ repo }) => repo),
          normalizeRepo: (repo) =>
            relative(resolve(ledger.workbenchRoot), resolve(ledger.workbenchRoot, repo)) || ".",
        }
      : undefined,
  );
}

/** Count tasks across both lists. Multiple unresolved repositories count as one closed child. */
export function childCounts(ledger: ReadLedger, rows: TaskRecord[]) {
  const parents = new Set(rows.map((row) => row.parent_task_id).filter(Boolean));
  return (row: TaskRecord) => {
    const children = parents.has(row.task_id) ? taskChildren(ledger, row) : [];
    let open = 0;
    let pending = 0;
    for (const { task, summary, pendingClose } of children) {
      if (task.status === "OPEN" || task.status === "HANDED_OFF") open++;
      if (task.status === "CLOSED" && (pendingClose || summary.pending.length)) pending++;
    }
    return { child_count: children.length, open_child_count: open, pending_absorb_count: pending };
  };
}

/** Resolve only direct relatives in the caller's read snapshot, retaining the ledger's close witnesses. */
export function taskFamily(ledger: ReadLedger, row: TaskRecord) {
  const parent = row.parent_task_id ? ledger.getTask(row.parent_task_id) : null;
  const children = taskChildren(ledger, row).map(({ task, summary, pendingClose }) => {
    const { endpoint, closed_at } = ledger.getTask(task.task_id)!;
    return {
      ...summary,
      title: task.title,
      created_at: task.created_at,
      endpoint,
      closed_at,
      pending_without_repos: pendingClose,
    };
  });
  return {
    parent: parent && { task_id: parent.task_id, title: parent.title, status: parent.status },
    children,
  };
}
