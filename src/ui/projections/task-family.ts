import { summarizeChildren } from "../../ledger/absorb/children";
import type { Ledger } from "../../ledger/store";
import type { TaskRecord } from "../../ledger/types";

/** Count tasks across both lists. Multiple unresolved repositories count as one closed child. */
export function childCounts(ledger: Ledger, rows: TaskRecord[]) {
  const parents = new Set(rows.map((row) => row.parent_task_id).filter(Boolean));
  return (id: string) => {
    const children = parents.has(id) ? summarizeChildren(ledger, id) : [];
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
export function taskFamily(ledger: Ledger, row: TaskRecord) {
  const parent = row.parent_task_id ? ledger.getTask(row.parent_task_id) : null;
  const children = summarizeChildren(ledger, row.task_id).map(({ task, summary, pendingClose }) => {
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
