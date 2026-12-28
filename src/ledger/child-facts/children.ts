import { canonicalRepoPath } from "../../workbench/config";
import type { EventRecord, TaskReadAccess, TaskRecord, TaskRepoRecord, TaskStatus } from "../base/types";

type Disposition = { child_id: string; close_seq: number; close_hash: string; repos: string[] };

export interface ChildSummary {
  task_id: string;
  status: TaskStatus;
  absorbed: string[];
  discarded: string[];
  pending: string[];
}

type ChildTask = Pick<TaskRecord, "task_id" | "title" | "status" | "created_at">;
type ChildReader = Pick<TaskReadAccess, "db" | "workbenchRoot" | "getTaskRepos">;
type ChildScope = {
  repos: string[];
  normalizeRepo: (repo: string) => string;
};

/** Return the latest opening or reopening session. Resuming a handoff preserves this anchor. */
export function parentSession(ledger: TaskReadAccess, taskId: string): string | null {
  const row = ledger.db
    .query<{ session_id: string | null }, [string]>(
      `SELECT session_id FROM events WHERE task_id=? AND event_type IN ('TASK_OPENED', 'TASK_REOPENED')
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(taskId);
  return row?.session_id || null;
}

/** Return the closure witness used for dispositions and their retries. */
export function childClosure(ledger: Pick<TaskReadAccess, "db">, taskId: string): EventRecord | null {
  return ledger.db
    .query<EventRecord, [string]>(
      "SELECT * FROM events WHERE task_id=? AND event_type='TASK_CLOSED' ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId);
}

/** Return the active top-level parent required for a new or reopened child. */
export function requireActiveParent(ledger: TaskReadAccess, childId: string, parentId: string) {
  if (parentId === childId) throw new Error("A task cannot be its own parent: " + childId);
  const parent = ledger.getTask(parentId);
  if (!parent) throw new Error("Parent task not found: " + parentId);
  if (parent.parent_task_id) throw new Error("A child task cannot be a parent: " + parentId);
  if (parent.status !== "OPEN" && parent.status !== "HANDED_OFF")
    throw new Error("Parent task " + parentId + " must be OPEN or HANDED_OFF; found " + parent.status);
  return parent;
}

/** A child with any recorded disposition cannot reopen, even if other repositories remain pending. */
export function hasChildDisposition(ledger: TaskReadAccess, parentId: string, childId: string): boolean {
  return Boolean(
    ledger.db
      .query(
        `SELECT 1 FROM events WHERE task_id=? AND event_type IN ('CHILD_ABSORBED', 'CHILD_DISCARDED')
       AND json_extract(payload_json,'$.child_id')=? LIMIT 1`,
      )
      .get(parentId, childId),
  );
}

/** Read direct child dispositions in creation order, with an optional caller-provided repository scope. */
export function summarizeChildren(
  ledger: ChildReader,
  parent: string,
  readScope?: (task: ChildTask, close: EventRecord | null) => ChildScope | undefined,
) {
  const schema = ledger.db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  if (!schema || schema.user_version < 7) return [];
  const tasks = ledger.db
    .query<ChildTask, [string]>(
      "SELECT task_id, title, status, created_at FROM tasks WHERE parent_task_id=? ORDER BY created_at, task_id",
    )
    .all(parent);
  if (!tasks.length) return [];
  const dispositions = new Map<string, (Disposition & { discarded: boolean })[]>();
  const events = ledger.db
    .query<Pick<EventRecord, "event_type" | "payload_json">, [string]>(
      "SELECT event_type,payload_json FROM events WHERE task_id=? AND event_type IN ('CHILD_ABSORBED','CHILD_DISCARDED') ORDER BY seq",
    )
    .all(parent);
  for (const event of events) {
    const payload: Disposition = JSON.parse(event.payload_json);
    const rows = dispositions.get(payload.child_id) ?? [];
    rows.push({ ...payload, discarded: event.event_type === "CHILD_DISCARDED" });
    dispositions.set(payload.child_id, rows);
  }
  return tasks.map((task) => {
    const summary: ChildSummary = {
      task_id: task.task_id,
      status: task.status,
      absorbed: [],
      discarded: [],
      pending: [],
    };
    if (task.status === "CANCELLED" || task.status === "ABANDONED")
      return { task, summary, pendingClose: false };
    const close = task.status === "CLOSED" ? childClosure(ledger, task.task_id) : null;
    const scope = readScope?.(task, close) ?? canonicalChildScope(ledger, task, close);
    const canonicalRepos = (repos: string[]) => [...new Set(repos.map(scope.normalizeRepo))].sort();
    const repos = canonicalRepos(scope.repos);
    const current =
      dispositions
        .get(task.task_id)
        ?.filter((d) => d.close_seq === close?.seq && d.close_hash === close?.entry_hash) ?? [];
    summary.absorbed = canonicalRepos(current.filter((d) => !d.discarded).flatMap((d) => d.repos));
    summary.discarded = canonicalRepos(current.filter((d) => d.discarded).flatMap((d) => d.repos));
    const disposed = new Set([...summary.absorbed, ...summary.discarded]);
    summary.pending = repos.filter((repo) => !disposed.has(repo));
    const pendingClose = task.status === "CLOSED" && !repos.length && !current.some((d) => d.discarded);
    return { task, summary, pendingClose };
  });
}

/** Preserve the canonical scope used by ledger lifecycle and delivery rules. */
function canonicalChildScope(ledger: ChildReader, task: ChildTask, close: EventRecord | null): ChildScope {
  const payload: { closed_repos?: TaskRepoRecord[] } = close ? JSON.parse(close.payload_json) : {};
  return {
    repos: (payload.closed_repos ?? ledger.getTaskRepos(task.task_id)).map((r) => r.repo),
    normalizeRepo: (repo) => canonicalRepoPath(ledger.workbenchRoot, repo),
  };
}

/** Summarize the direct children and canonical repository scopes of their recorded dispositions. */
export function childSummaries(ledger: TaskReadAccess, parent: string): ChildSummary[] {
  return summarizeChildren(ledger, parent)
    .map(({ summary }) => summary)
    .sort(byTaskId);
}

function byTaskId(a: ChildSummary, b: ChildSummary) {
  return a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0;
}

/** Return all unresolved child blockers, including task-level blockers for children without repositories. */
export function childReadinessGaps(ledger: TaskReadAccess, parent: string): string[] {
  const gaps: string[] = [];
  for (const { summary, pendingClose } of summarizeChildren(ledger, parent).sort((a, b) =>
    byTaskId(a.summary, b.summary),
  )) {
    const { task_id, status, pending } = summary;
    const scope = pending.length ? pending.join(", ") : "task-level (no repositories)";
    if (status === "OPEN" || status === "HANDED_OFF")
      gaps.push(
        "Child task " + task_id + " is " + status + " and must close or cancel; pending scope: " + scope,
      );
    else if (pendingClose || pending.length)
      gaps.push("Child task " + task_id + " is CLOSED and has undisposed results; pending scope: " + scope);
  }
  return gaps;
}

/** Reject terminal parent transitions before any state or evidence is written. */
export function requireResolvedChildren(ledger: TaskReadAccess, parent: string) {
  const gaps = childReadinessGaps(ledger, parent);
  if (gaps.length) throw new Error("Task " + parent + " has unresolved child tasks:\n- " + gaps.join("\n- "));
}
