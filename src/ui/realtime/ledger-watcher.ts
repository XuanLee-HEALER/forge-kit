import { readChanges, type Baseline } from "../../ledger/ui-queries/watcher";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { ledgerDbPath } from "../../ledger/base/types";
import { directoryObserver } from "./directory-observer";
import { ledgerError, withReadLedger } from "../projections/ledger-reader";

export type Notice = { event: string; data: object };
const batchLimit = 64;
type ApprovalBaseline = Baseline["approvals"] extends Map<string, infer Value> ? Value : never;
type Approval = ApprovalBaseline["rows"] extends Map<string, infer Value> ? Value : never;
type WireBaseline = Omit<Baseline, "approvals"> & {
  approvals: [string, { watermark: string; rows: [string, Approval][] }][];
};

/** Serialize ledger changes for the worker transport, preserving map keys. */
export function readNoticeBaseline(root: string, params: Record<string, unknown>): WireBaseline {
  const wire = params.baseline;
  let previous: Baseline | undefined;
  if (wire !== undefined) {
    const value = wire as WireBaseline;
    if (
      !value ||
      !Number.isSafeInteger(value.max) ||
      value.max < 0 ||
      typeof value.tasks !== "string" ||
      !Array.isArray(value.milestones) ||
      !Array.isArray(value.approvals)
    )
      throw ledgerError(new Error());
    previous = decodeBaseline(value);
  }
  const current = withReadLedger(root, (ledger) => readChanges(ledger.db, previous, batchLimit));
  return encodeBaseline(current);
}
function encodeBaseline(current: Baseline): WireBaseline {
  return {
    ...current,
    approvals: [...current.approvals].map(([key, value]) => [key, { ...value, rows: [...value.rows] }]),
  };
}
function decodeBaseline(current: WireBaseline): Baseline {
  return {
    ...current,
    approvals: new Map(
      current.approvals.map(([key, value]) => [key, { ...value, rows: new Map(value.rows) }]),
    ),
  };
}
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

/** Observe one instance while its binding is subscribed. No connection persists between signals. */
export function watchLedger(
  instanceId: string,
  root: string,
  isCurrent: () => boolean,
  publish: (notice: Notice) => void,
  sourceChanged: (() => void) | undefined,
  readBackground: (params: { baseline?: WireBaseline; batchLimit: number }) => Promise<WireBaseline>,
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
    // Anchor the window to its first signal so duplicate events or sustained writes cannot postpone it.
    if (closed || timer !== undefined) return;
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

  let reading = false;
  async function readLatest() {
    if (closed || !isCurrent() || closed) return;
    if (reading) {
      schedule();
      return;
    }
    observer.refresh();
    const source = sourceStamp(root);
    if (source.revision === previousSource?.revision && baseline) return;
    const alreadySampled = previousSource !== undefined;
    const replaced = previousSource !== undefined && source.identity !== previousSource.identity;
    previousSource = source;
    reading = true;
    try {
      const latest = decodeBaseline(
        await readBackground({
          baseline: !replaced && baseline ? encodeBaseline(baseline) : undefined,
          batchLimit,
        }),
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
    } finally {
      reading = false;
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
