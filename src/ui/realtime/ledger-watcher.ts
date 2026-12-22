import { readLedgerSchemaVersion, supportsTaskInspection } from "../../ledger/schema-version";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReadLedger } from "../projections/ledger-reader";
import { ledgerDbPath } from "../../ledger/types";
import { directoryObserver } from "./directory-observer";
import { ledgerError, withReadLedger } from "../projections/ledger-reader";

export type Notice = { event: string; data: object };
type Approval = { kind: string; id: string; task_id: string | null; status: string; revision: string };
type Milestone = {
  task_id: string;
  parent_task_id?: string | null;
  seq: number;
  event_type: string;
  status: string | null;
  ts: string;
};
const batchLimit = 64;
const debounceMs = 200;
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
type Baseline = {
  max: number;
  milestones: Milestone[];
  tasks: string;
  approvals: Map<string, ApprovalBaseline>;
};

const approvalKey = ({ id, task_id }: Approval) => JSON.stringify([id, task_id]);

/** Fetch details only for a category whose row count, status, identity bounds, or time watermarks moved. */
function readApprovals(ledger: ReadLedger, previous: Baseline | undefined) {
  const approvals = new Map<string, ApprovalBaseline>();
  for (const { kind, table, id, task, timestamps } of approvalSources) {
    const fields = [id, ...(kind === "release" ? [] : [task]), ...timestamps];
    const bounds = fields.flatMap((field) => [`MIN(${field})`, `MAX(${field})`, `COUNT(${field})`]);
    const states = ledger.db
      .query(`
        SELECT status, COUNT(*), TOTAL(rowid), ${bounds.join(", ")}
        FROM ${table} GROUP BY status ORDER BY status
      `)
      .values();
    const associations =
      kind === "release"
        ? ledger.db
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
    const changed = ledger.db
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

/** A ledger stamp ignores shared-memory writes from SQLite readers. */
function sourceStamp(root: string) {
  const path = ledgerDbPath(root);
  for (const directory of [root, join(root, ".workbench"), dirname(path)]) {
    try {
      const stat = lstatSync(directory, { bigint: true });
      if (!stat.isDirectory() || realpathSync.native(directory) !== directory)
        return { identity: "", revision: "unsafe" };
    } catch (error) {
      return { identity: "", revision: (error as NodeJS.ErrnoException).code ?? "unavailable" };
    }
  }
  function statFile(name: string) {
    try {
      const stat = lstatSync(name, { bigint: true });
      if (!stat.isFile()) return ["unsafe", "unsafe"];
      return [`${stat.dev}:${stat.ino}`, `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`];
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ?? "unavailable";
      return [reason, reason];
    }
  }
  const [identity, main] = statFile(path);
  const [wal, revision] = statFile(path + "-wal");
  const [shared] = statFile(path + "-shm");
  const [journal, journalRev] = statFile(path + "-journal");
  return { identity, revision: `${identity}:${main}:${wal}:${revision}:${shared}:${journal}:${journalRev}` };
}

/** Read bounded event increments and lightweight state summaries from the same snapshot. */
function readChanges(ledger: ReadLedger, previous: Baseline | undefined): Baseline {
  const db = ledger.db;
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
  return { max, milestones, tasks: JSON.stringify(tasks), approvals: readApprovals(ledger, previous) };
}

/** Observe one instance while its binding is subscribed. No connection persists between signals. */
export function watchLedger(
  instanceId: string,
  root: string,
  isCurrent: () => boolean,
  publish: (notice: Notice) => void,
  sourceChanged?: () => void,
) {
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let baseline: Baseline | undefined;
  let previousSource: ReturnType<typeof sourceStamp> | undefined;
  let health: string | undefined;

  const observer = directoryObserver(
    dirname(root),
    dirname(ledgerDbPath(root)),
    ["ledger.sqlite", "ledger.sqlite-wal", "ledger.sqlite-shm", "ledger.sqlite-journal"],
    true,
    schedule,
  );

  function schedule() {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      readLatest();
    }, debounceMs);
  }

  function reportHealth(reason: string | null) {
    const stamp = reason ?? "";
    if (stamp === health) return;
    health = stamp;
    publish({
      event: "instance.health",
      data: { instance_id: instanceId, available: reason === null, reason },
    });
  }

  function snapshot(reason: string) {
    publish({ event: "snapshot.required", data: { instance_id: instanceId, reason } });
  }

  /** Coalesce changes and refresh when an increment cannot be proven complete. */
  function reportChanges(previous: Baseline, current: Baseline) {
    if (current.max < previous.max || current.milestones.length > batchLimit) {
      snapshot("ledger_changed");
    } else {
      for (const milestone of current.milestones)
        publish({ event: "ledger.milestone", data: { instance_id: instanceId, ...milestone } });
      if (previous.tasks !== current.tasks && current.milestones.length === 0) snapshot("tasks_changed");
    }
    let removed = false;
    for (const [kind, state] of current.approvals) {
      const prior = previous.approvals.get(kind);
      if (prior === state) continue;
      let retained = 0;
      for (const [key, approval] of state.rows) {
        const { revision, ...data } = approval;
        const old = prior?.rows.get(key);
        if (old) retained++;
        if (old?.status !== approval.status || old?.revision !== revision)
          publish({ event: "approval.changed", data: { instance_id: instanceId, ...data } });
      }
      if (prior && retained < prior.rows.size) removed = true;
    }
    if (removed) snapshot("approvals_changed");
  }

  function readLatest() {
    if (closed || !isCurrent() || closed) return;
    observer.refresh();
    const source = sourceStamp(root);
    if (source.revision === previousSource?.revision && baseline) return;
    const alreadySampled = previousSource !== undefined;
    const replaced = previousSource !== undefined && source.identity !== previousSource.identity;
    previousSource = source;
    try {
      const latest = withReadLedger(root, (ledger) => readChanges(ledger, replaced ? undefined : baseline));
      const previous = baseline;
      baseline = latest;
      if (!isCurrent() || closed) return;
      const recovering = health !== undefined && health !== "";
      reportHealth(null);
      if (replaced || recovering) snapshot("ledger_reopened");
      else if (previous) reportChanges(previous, latest);
    } catch (error) {
      baseline = undefined;
      if (!isCurrent() || closed) return;
      reportHealth(ledgerError(error).code);
    }
    if (alreadySampled && !closed) sourceChanged?.();
  }

  return {
    start: readLatest,
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      observer.close();
    },
  };
}
