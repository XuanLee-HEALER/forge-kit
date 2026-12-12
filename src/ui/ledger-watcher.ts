import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ledger } from "../ledger/store";
import { ledgerDbPath } from "../ledger/types";
import { directoryObserver } from "./directory-observer";
import { ledgerError, withReadLedger } from "./ledger-reader";

export type Notice = { event: string; data: object };
type Approval = { kind: string; id: string; task_id: string | null; status: string; revision: string };
type Milestone = { task_id: string; seq: number; event_type: string; status: string | null; ts: string };
const batchLimit = 64;
const debounceMs = 200;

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
function readChanges(ledger: Ledger, previous: number | null) {
  const db = ledger.db;
  const max = db.query<{ id: number }, []>("SELECT COALESCE(MAX(id),0) AS id FROM events").get()!.id;
  const milestones =
    previous === null || previous >= max
      ? []
      : db
          .query<Milestone, [number, number]>(`
    SELECT task_id,seq,event_type,ts,
           CASE WHEN json_valid(payload_json) THEN
             CASE WHEN json_type(payload_json,'$.status')='text' THEN json_extract(payload_json,'$.status') END
           END AS status
    FROM events WHERE id > ? ORDER BY id LIMIT ?
  `)
          .all(previous, batchLimit + 1);
  const tasks = db
    .query(`
    SELECT status,COUNT(*) AS count,MAX(updated_at) AS updated_at FROM tasks GROUP BY status ORDER BY status
  `)
    .all();
  const approvals = db
    .query<Approval, []>(`
    SELECT 'runbook' AS kind,runbook_id AS id,task_id,status,
      json_array(created_at,approved_at,expires_at,completed_at,revoked_at) AS revision
    FROM runbooks
    UNION ALL
    SELECT 'blocker',blocker_id,task_id,status,json_array(opened_at,closed_at) FROM task_blockers
    UNION ALL
    SELECT 'fast_track',envelope_id,task_id,status,json_array(updated_at) FROM fast_track_envelopes
    UNION ALL
    SELECT 'release',release_id,
      (SELECT CASE WHEN COUNT(DISTINCT task_id)=1 THEN MIN(task_id) END FROM release_items WHERE release_id=r.release_id),
      status,json_array(updated_at) FROM releases AS r
  `)
    .all();
  return { max, milestones, tasks: JSON.stringify(tasks), approvals };
}

type Baseline = ReturnType<typeof readChanges>;
const approvalKey = ({ kind, id, task_id }: Approval) => JSON.stringify([kind, id, task_id]);

/** Observe one instance while its binding is subscribed. No connection persists between signals. */
export function watchLedger(
  instanceId: string,
  root: string,
  isCurrent: () => boolean,
  publish: (notice: Notice) => void,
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
    const old = new Map(previous.approvals.map((approval) => [approvalKey(approval), approval]));
    for (const approval of current.approvals) {
      const { revision, ...data } = approval;
      const key = approvalKey(approval);
      const prior = old.get(key);
      if (prior?.status !== approval.status || prior?.revision !== revision)
        publish({ event: "approval.changed", data: { instance_id: instanceId, ...data } });
      old.delete(key);
    }
    if (old.size) snapshot("approvals_changed");
  }

  function readLatest() {
    if (closed || !isCurrent() || closed) return;
    observer.refresh();
    const source = sourceStamp(root);
    if (source.revision === previousSource?.revision && baseline) return;
    const replaced = previousSource !== undefined && source.identity !== previousSource.identity;
    previousSource = source;
    try {
      const latest = withReadLedger(root, (ledger) =>
        readChanges(ledger, replaced ? null : (baseline?.max ?? null)),
      );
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
