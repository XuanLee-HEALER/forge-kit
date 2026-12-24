import type { Database } from "bun:sqlite";
import { readLedgerSchemaVersion, supportsTaskInspection } from "../base/schema-version";
type Approval = { kind: string; id: string; task_id: string | null; status: string; revision: string };
type Milestone = {
  task_id: string;
  parent_task_id?: string | null;
  seq: number;
  event_type: string;
  status: string | null;
  ts: string;
};
const approvalSources = [
  {
    kind: "runbook",
    table: "runbooks",
    id: "runbook_id",
    task: "task_id",
    timestamps: ["created_at", "approved_at", "expires_at", "completed_at", "revoked_at"],
  },
  {
    kind: "blocker",
    table: "task_blockers",
    id: "blocker_id",
    task: "task_id",
    timestamps: ["opened_at", "closed_at"],
  },
  {
    kind: "fast_track",
    table: "fast_track_envelopes",
    id: "envelope_id",
    task: "task_id",
    timestamps: ["updated_at"],
  },
  {
    kind: "release",
    table: "releases",
    id: "release_id",
    task: `(SELECT CASE WHEN COUNT(DISTINCT task_id)=1 THEN MIN(task_id) END
      FROM release_items WHERE release_id=source.release_id)`,
    timestamps: ["updated_at"],
  },
] as const;

type ApprovalBaseline = { watermark: string; rows: Map<string, Approval> };
export type Baseline = {
  max: number;
  milestones: Milestone[];
  tasks: string;
  approvals: Map<string, ApprovalBaseline>;
};

const approvalKey = ({ id, task_id }: Approval) => JSON.stringify([id, task_id]);

/** Fetch details only for a category whose row count, status, identity bounds, or time watermarks moved. */
function readApprovals(db: Database, previous: Baseline | undefined) {
  const approvals = new Map<string, ApprovalBaseline>();
  for (const { kind, table, id, task, timestamps } of approvalSources) {
    const fields = [id, ...(kind === "release" ? [] : [task]), ...timestamps];
    const bounds = fields.flatMap((field) => [`MIN(${field})`, `MAX(${field})`, `COUNT(${field})`]);
    const states = db
      .query(`
        SELECT status, COUNT(*), TOTAL(rowid), ${bounds.join(", ")}
        FROM ${table} GROUP BY status ORDER BY status
      `)
      .values();
    const associations =
      kind === "release"
        ? db
            .query(`
              SELECT COUNT(*), TOTAL(rowid), MIN(release_id), MAX(release_id), MIN(task_id), MAX(task_id)
              FROM release_items
            `)
            .values()
        : null;
    const watermark = JSON.stringify([states, associations]);
    const prior = previous?.approvals.get(kind);
    if (prior?.watermark === watermark) {
      approvals.set(kind, prior);
      continue;
    }

    const rows = new Map<string, Approval>();
    const changed = db
      .query<Approval, [string]>(`
        SELECT ? AS kind, ${id} AS id, ${task} AS task_id, status,
          json_array(${timestamps.join(", ")}) AS revision
        FROM ${table} AS source
      `)
      .all(kind);
    for (const approval of changed) rows.set(approvalKey(approval), approval);
    approvals.set(kind, { watermark, rows });
  }
  return approvals;
}

/** Read bounded event increments and lightweight state summaries from the same snapshot. */
export function readChanges(db: Database, previous: Baseline | undefined, batchLimit: number): Baseline {
  const max = db.query<{ id: number }, []>("SELECT COALESCE(MAX(id),0) AS id FROM events").get()!.id;
  const milestones =
    !previous || previous.max >= max
      ? []
      : db
          .query<Milestone, [number, number]>(`
    SELECT task_id,seq,event_type,ts,
           ${
             supportsTaskInspection(readLedgerSchemaVersion(db))
               ? "(SELECT parent_task_id FROM tasks WHERE tasks.task_id=events.task_id) AS parent_task_id,"
               : ""
           }
           CASE WHEN json_valid(payload_json) THEN
             CASE WHEN json_type(payload_json,'$.status')='text' THEN json_extract(payload_json,'$.status') END
           END AS status
    FROM events WHERE id > ? ORDER BY id LIMIT ?
  `)
          .all(previous.max, batchLimit + 1);
  const tasks = db
    .query(`
    SELECT status,COUNT(*) AS count,MAX(updated_at) AS updated_at FROM tasks GROUP BY status ORDER BY status
  `)
    .all();
  return { max, milestones, tasks: JSON.stringify(tasks), approvals: readApprovals(db, previous) };
}
