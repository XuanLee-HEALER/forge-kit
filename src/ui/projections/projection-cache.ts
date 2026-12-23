import { readLedgerSchemaVersion, supportsTaskInspection } from "../../ledger/schema-version";
import { createSha256 } from "../../shared/hash";
import { withSpecReadScope } from "../../ledger/spec/spec-read-scope";
import type { ReadLedger } from "./ledger-reader";
import { PatchCache } from "../changes/patch-cache";
import { evidenceHistoryEventTypes } from "./evidence-history";
import { ProjectionInputs, verifyWitness } from "./projection-witness";
import { redactUiValue } from "../response-redaction";
import { milestoneTypes } from "./task-projections";

const approvalTables = [
  ["task_blockers", "task_id, blocker_id"],
  ["runbooks", "runbook_id"],
  ["fast_track_envelopes", "envelope_id"],
  ["releases", "release_id"],
  ["release_items", "release_id, merge_order, task_id, repo, pr_number"],
] as const;

const gateEventTypes = [
  ...evidenceHistoryEventTypes,
  "TASK_CLOSED",
  "EVIDENCE_ADVANCED",
  "CHILD_ABSORBED",
  "CHILD_DISCARDED",
  "RISK_WAIVER_CREATED",
  "RISK_WAIVER_APPROVED",
  "RISK_WAIVER_REVOKED",
];
const detailEventTypes = [
  ...new Set([
    ...gateEventTypes,
    ...milestoneTypes,
    "SHIP_ACTION_CONFIRMED",
    "FAST_TRACK_REDEEMED",
    "FAST_TRACK_DEGRADED",
  ]),
];

/** Digest the current snapshot's applicable rows without decoding ledger payloads. */
function ledgerRevision(ledger: ReadLedger, database: string, id: string | undefined): string {
  const hash = createSha256().update(JSON.stringify(database));
  function add(row: unknown) {
    hash.update(JSON.stringify(row)).update("\n");
  }
  function table(sql: string, ...bindings: string[]) {
    add([sql, bindings]);
    for (const row of ledger.db.query<unknown, string[]>(sql).iterate(...bindings)) add(row);
  }
  table("SELECT COUNT(*) FROM events");
  table("SELECT MAX(id) FROM events");
  if (id !== undefined) table("SELECT COUNT(*) FROM tasks");
  for (const [name, order] of approvalTables) table("SELECT * FROM " + name + " ORDER BY " + order);
  const types = (id === undefined ? gateEventTypes : detailEventTypes)
    .map((type) => "'" + type + "'")
    .join(",");
  if (id === undefined) {
    // Archived cards expose evidence too. Stream the relevant rows once, including close witnesses.
    table("SELECT * FROM tasks ORDER BY task_id");
    table("SELECT * FROM task_repos ORDER BY task_id, repo, branch");
    table("SELECT * FROM events WHERE event_type IN (" + types + ") ORDER BY task_id, seq");
  } else {
    const task = ledger.getTask(id);
    add(task);
    table("SELECT * FROM task_repos WHERE task_id=? ORDER BY repo, branch", id);
    table("SELECT * FROM events WHERE task_id=? AND event_type IN (" + types + ") ORDER BY seq", id);
    if (task?.parent_task_id) add(ledger.getTask(task.parent_task_id));
    else if (supportsTaskInspection(readLedgerSchemaVersion(ledger.db))) {
      const children = "SELECT task_id FROM tasks WHERE parent_task_id=?";
      table("SELECT * FROM tasks WHERE parent_task_id=? ORDER BY task_id", id);
      table(`SELECT * FROM task_repos WHERE task_id IN (${children}) ORDER BY task_id,repo,branch`, id);
      table(
        `SELECT * FROM events WHERE task_id IN (${children}) AND event_type='TASK_CLOSED' ORDER BY task_id,seq`,
        id,
      );
    }
  }
  return hash.digest("hex");
}

type Projection = {
  ledger: string;
  inputs: NonNullable<ReturnType<ProjectionInputs["complete"]>>;
  value: unknown;
};

/** Scope entries to one serving process, with a fixed entry and serialized byte limit. */
export class ProjectionCache {
  private entries = new PatchCache<Projection>();
  private epoch = 0;
  private stopped = false;

  /** Prevent a previous registry or root generation from returning or publishing an entry. */
  invalidate(): void {
    this.entries = new PatchCache<Projection>();
    this.epoch++;
  }

  close(): void {
    this.stopped = true;
    this.invalidate();
  }

  /** Look up or compute inside SQLite. Commit to the cache only when the caller finishes its checks. */
  read(
    ledger: ReadLedger,
    database: string,
    key: string,
    id: string | undefined,
    project: () => unknown,
    allowHit = true,
    excluded?: ReadonlySet<string>,
  ) {
    const epoch = this.epoch;
    const revision = ledgerRevision(ledger, database, id);
    const cached = allowHit ? this.entries.get(key) : undefined;
    if (cached?.ledger === revision && verifyWitness(cached.inputs)) {
      return {
        value: cached.value,
        hit: true,
        check: () => ({ stable: verifyWitness(cached.inputs), repair: undefined }),
        publish: () => {},
      };
    }

    const observed = new ProjectionInputs(excluded);
    const value = observed.collect(() => withSpecReadScope(() => redactUiValue(project())));
    const inputs = observed.complete();
    return {
      value,
      hit: false,
      check: () => observed.unstable(),
      publish: () => {
        if (!this.stopped && this.epoch === epoch && inputs)
          this.entries.set(key, { ledger: revision, inputs, value });
      },
    };
  }
}
