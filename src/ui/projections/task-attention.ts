import type { SQLQueryBindings } from "bun:sqlite";
import type { ReadLedger } from "./ledger-reader";

export type Attention = {
  kind: "runbook" | "fast_track" | "blocker" | "spec_drift" | "release";
  id: string;
  task_id: string | null;
  status: string;
  title: string;
  ts: string | null;
};

const runbookTasks = `json_each(CASE WHEN json_valid(runbooks.actions_json)
  THEN runbooks.actions_json END, '$.task_ids')`;

const approvals = [
  {
    select: `SELECT 'runbook' AS kind, runbook_id AS id,
      (SELECT CASE WHEN COUNT(DISTINCT linked)=1 THEN MIN(linked) END FROM (
        SELECT runbooks.task_id AS linked UNION
        SELECT value FROM ${runbookTasks} WHERE type='text' UNION
        SELECT release_items.task_id FROM release_items JOIN releases USING (release_id)
          WHERE releases.runbook_id=runbooks.runbook_id
      )) AS task_id,
      status, title, COALESCE(revoked_at,completed_at,approved_at,created_at) AS ts FROM runbooks`,
    pending: "status='PENDING'",
    task: `task_id=? OR EXISTS(SELECT 1 FROM ${runbookTasks} WHERE type='text' AND value=?) OR runbook_id IN
      (SELECT runbook_id FROM releases JOIN release_items USING (release_id) WHERE release_items.task_id=?)`,
  },
  {
    select: `SELECT 'fast_track' AS kind, envelope_id AS id, task_id, status,
      target_endpoint AS title, updated_at AS ts FROM fast_track_envelopes`,
    pending: "status='PENDING'",
    task: "task_id=?",
  },
  {
    select: `SELECT 'blocker' AS kind, blocker_id AS id, task_id, status,
      summary AS title, COALESCE(closed_at,opened_at) AS ts FROM task_blockers`,
    pending: "status='OPEN'",
    task: "task_id=?",
  },
  {
    select: `SELECT 'release' AS kind, release_id AS id,
      (SELECT CASE WHEN COUNT(DISTINCT task_id)=1 THEN MIN(task_id) END
        FROM release_items WHERE release_id=releases.release_id) AS task_id,
      status, title, updated_at AS ts FROM releases`,
    pending: "status NOT IN ('COMPLETED','CANCELLED')",
    task: "release_id IN (SELECT release_id FROM release_items WHERE task_id=?)",
  },
];

/** Read pending items for the overview or full approval and blocker history for a task. */
export function attentionRows(ledger: ReadLedger, taskId?: string) {
  const values: SQLQueryBindings[] = [];
  const selects = approvals.map((row, index) => {
    if (taskId === undefined) return row.select + " WHERE " + row.pending;
    values.push(taskId);
    if (index === 0) values.push(taskId, taskId);
    return row.select + " WHERE " + row.task;
  });
  const candidates = selects.join(" UNION ALL ");
  // Only the overview hides pending items whose unique owner is a retained terminal task.
  const selected =
    taskId === undefined
      ? `SELECT attention.* FROM (${candidates}) AS attention WHERE NOT EXISTS (
          SELECT 1 FROM tasks WHERE tasks.task_id=attention.task_id
          AND tasks.status IN ('CLOSED','CANCELLED'))`
      : candidates;
  return ledger.db
    .query<Attention, SQLQueryBindings[]>(selected + " ORDER BY ts DESC, kind, id")
    .all(...values);
}
