import type { Instance } from "../../instance-registry/registry";
import type { TaskRecord } from "../../ledger/base/types";
import { withSpecReadScope } from "../../ledger/spec/spec-read-scope";
import { archivedTaskCount, readActiveTasks } from "../../ledger/ui-queries/task-lists";
import { summarizeInstance, type InstanceSummary } from "../instances";
import { PatchCache } from "../changes/patch-cache";
import { taskNotFound } from "../http/http-error";
import { withMaterializedLedger, type ReadLedger } from "./ledger-reader";
import { blueprint, unknownHealth } from "./blueprint";
import { ProjectionInputs, observeCachedWitness } from "./projection-witness";
import {
  activeCards,
  activeTaskDetail,
  archivedPage,
  ArchivedSummaries,
  overview,
  task,
} from "./task-projections";
import { workflow } from "./workflow";

export type Resource =
  | "home"
  | "home-light"
  | "workspace"
  | "blueprint"
  | "archived"
  | "workflow"
  | "overview"
  | "task"
  | "instance";
export type MaterializeParams = {
  taskId?: string;
  version?: string;
  limit?: number;
  cursor?: number;
  q?: string;
  status?: string;
};

type ActiveResult = {
  value: ReturnType<typeof activeTaskDetail>;
  witness: NonNullable<ReturnType<ProjectionInputs["complete"]>>;
};

/** Reuse fully validated active task projections for one instance and input generation. */
export class MaterializeCache {
  archived = new ArchivedSummaries();
  private active = new PatchCache<ActiveResult>();

  invalidate() {
    this.archived = new ArchivedSummaries();
    this.active = new PatchCache<ActiveResult>();
  }

  task(ledger: ReadLedger, row: TaskRecord, database: string, version?: string) {
    if (version === undefined) return activeTaskDetail(ledger, row);
    const key = JSON.stringify([database, version, row.task_id, row.tip_hash, row.updated_at]);
    const cached = this.active.get(key);
    if (cached && observeCachedWitness(cached.witness)) return cached.value;
    const inputs = new ProjectionInputs();
    const value = inputs.collect(() => activeTaskDetail(ledger, row));
    const witness = inputs.complete();
    if (witness && inputs.unstable().stable) this.active.set(key, { value, witness });
    return value;
  }
}

function lightweightCards(ledger: ReadLedger) {
  return readActiveTasks(ledger.db).map(
    ({ task_id, title, status, endpoint, updated_at, open_blockers }) => ({
      task_id,
      title,
      status,
      endpoint,
      updated_at,
      open_blockers,
      repos: ledger.getTaskRepos(task_id).map(({ repo, branch, head_sha }) => ({ repo, branch, head_sha })),
      gap_count: null,
      phase_summary: null,
      nodes: null,
    }),
  );
}

function unavailableHome(instance: InstanceSummary) {
  return {
    ...instance,
    health: unknownHealth(instance),
    active_tasks: null,
    archived_count: null,
    attention_count: null,
  };
}

function home(
  ledger: ReadLedger,
  instance: InstanceSummary,
  read: (ledger: ReadLedger, row: TaskRecord) => ReturnType<typeof activeTaskDetail>,
  light: boolean,
) {
  const active = light ? null : activeCards(ledger, read);
  const active_tasks =
    active?.active_tasks.map(({ card }) => {
      const {
        task_id,
        title,
        status,
        endpoint,
        updated_at,
        gap_count,
        open_blockers,
        repos,
        phase_summary,
        nodes,
      } = card;
      return {
        task_id,
        title,
        status,
        endpoint,
        updated_at,
        gap_count,
        open_blockers,
        repos,
        phase_summary,
        nodes,
      };
    }) ?? lightweightCards(ledger);
  return {
    ...instance,
    health: unknownHealth(instance),
    active_tasks,
    archived_count: archivedTaskCount(ledger.db),
    attention_count: active?.attention.length ?? null,
  };
}

/** Dispatch the fixed projection resources inside the worker's validated readonly ledger. */
export function materialize(
  instance: Instance,
  resource: Resource,
  params: MaterializeParams,
  cache = new MaterializeCache(),
) {
  if (resource === "instance") return summarizeInstance(instance);
  try {
    return withMaterializedLedger(instance.root, (ledger, database) =>
      withSpecReadScope(() => {
        const metadata = summarizeInstance(instance, ledger);
        const read = (opened: ReadLedger, row: TaskRecord) =>
          cache.task(opened, row, database, params.version);
        switch (resource) {
          case "home":
          case "home-light":
            return home(ledger, metadata, read, resource === "home-light");
          case "workspace": {
            const { active_tasks, attention } = activeCards(ledger, read);
            return {
              instance: metadata,
              health: unknownHealth(metadata),
              blueprint: null,
              attention,
              active_tasks: active_tasks.map(({ card }) => card),
              archived_count: archivedTaskCount(ledger.db),
            };
          }
          case "blueprint":
            return blueprint(ledger, metadata);
          case "archived":
            return archivedPage(ledger, database, cache.archived, {
              limit: params.limit ?? 20,
              cursor: params.cursor ?? 0,
              q: params.q,
              status: params.status,
            });
          case "overview":
            return overview(ledger, metadata, database, cache.archived, read);
          case "task":
          case "workflow": {
            const row = ledger.getTask(params.taskId!);
            if (!row) throw taskNotFound();
            const active = row.status === "OPEN" || row.status === "HANDED_OFF";
            if (resource === "workflow")
              return workflow(ledger, row.task_id, active ? read(ledger, row) : undefined);
            return active ? read(ledger, row) : task(ledger, row.task_id);
          }
        }
      }),
    );
  } catch (error) {
    cache.invalidate();
    if (resource === "home" || resource === "home-light") {
      const metadata = summarizeInstance(instance);
      if (metadata.unavailable_reason) return unavailableHome(metadata);
    }
    throw error;
  }
}
