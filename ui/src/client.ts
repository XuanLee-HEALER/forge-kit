import { createContext } from "react";
import { useContext, useLayoutEffect, useMemo, useState } from "react";
import type { Overview, SessionList, TaskDetail } from "./contracts";
import { validateTaskDetail } from "./contracts/validate-task-detail";
import type { Freshness } from "./telemetry/types";
import { validateWorkflow } from "./pipeline/validate";
import { validateHome, validateWorkspace, validateBlueprint, validateArchived } from "./telemetry/validate";

interface Failure {
  message: string;
  retryable: boolean;
  code?: string;
  status?: number;
  scope?: string;
}

type Ready<T> = { state: "ready"; value: T; binding: string | null; updateError?: Failure };
export type Resource<T> =
  | { state: "loading" }
  | Ready<T>
  | { state: "failed"; error: Failure; invalidated?: true };

const loading = { state: "loading" } as const;
const snapshotLimit = 64;
const taskPath = /^(\/api\/instances\/[^/]+\/tasks\/([^/]+))(?:\/(.*))?$/;

function requestFailure(response?: Response): Failure {
  const status = response?.status;
  return {
    message: "无法读取观测服务，请检查连接后重试。",
    retryable: status === undefined || status < 400 || status >= 500,
    status,
    scope: response?.headers.get("X-Forge-Error-Scope") ?? undefined,
  };
}

async function responseFailure(response: Response): Promise<Failure> {
  const status = response.status;
  try {
    const body = await response.json();
    return {
      message: typeof body?.error?.message === "string" ? body.error.message : "请求未完成",
      retryable: typeof body?.error?.retryable === "boolean" ? body.error.retryable : status >= 500,
      code: typeof body?.error?.code === "string" ? body.error.code : undefined,
      status,
      scope: response.headers.get("X-Forge-Error-Scope") ?? undefined,
    };
  } catch {
    return requestFailure(response);
  }
}

async function fetchResource(path: string, signal: AbortSignal): Promise<Resource<unknown>> {
  let response: Response | undefined;
  try {
    response = await fetch(path, { signal, mode: "same-origin", redirect: "error" });
    if (!response.ok) return { state: "failed", error: await responseFailure(response) };
    return { state: "ready", value: await response.json(), binding: response.headers.get("X-Forge-Binding") };
  } catch {
    return { state: "failed", error: requestFailure(response) };
  }
}

export type Completion = {
  revision: number;
  refreshedAt?: string;
  instanceId?: string;
  instances?: Completion[];
};

interface PendingRequest {
  generation: number;
  revision: number;
  controller: AbortController;
  promise: Promise<void>;
}

interface Observation {
  listeners: Set<() => void>;
  resource?: Resource<unknown>;
}

interface SnapshotScope {
  instanceId: string;
  root?: string;
  binding?: string;
  refreshRegistry: () => void;
}

const bindingFailure: Failure = {
  message: "工作台或任务已变化，请重新选择后重试。",
  retryable: true,
};

/** Revalidate observed GET paths and retain at most 64 successful snapshots for later visits. */
export class SnapshotClient {
  private snapshots = new Map<string, Ready<unknown>>();
  private readRevisions = new WeakMap<Ready<unknown>, number>();
  private requests = new Map<string, PendingRequest>();
  private observations = new Map<string, Observation>();
  private statusListeners = new Set<() => void>();
  private generation = 0;
  private disposed = false;
  private bindingVersion = 0;
  private bindingInvalid = false;
  private bindingRechecking = false;
  private interactionVersion = 0;
  private homeRows = new Map<string, { binding: string; version: number }>();
  private homeRowSequence = 0;
  private completedHome = new Map<string, number>();

  constructor(private scope?: SnapshotScope) {}

  /** Preserve instance invalidation across resource loading transitions and subsequent recovery. */
  get bindingState() {
    return { version: this.bindingVersion, valid: !this.bindingInvalid && !this.disposed };
  }

  /** Keep interaction state separate from snapshots while a known binding is being rechecked. */
  get verificationState() {
    return {
      confirmed: !!this.scope?.binding && this.bindingState.valid,
      rechecking: this.bindingRechecking,
      interactionVersion: this.interactionVersion,
    };
  }

  /** Distinguish an explicitly withdrawn home row even if its binding token survives an outage. */
  homeRowVersion(id: string): number {
    return this.homeRows.get(id)?.version ?? 0;
  }

  /** Summarize only observed snapshots and in-flight reads for the shared status display. */
  visibleStatus() {
    const freshness: Freshness[] = [];
    let updateFailed = false;
    for (const [path] of this.observations) {
      const resource = this.get<{ freshness?: Freshness }>(path);
      if (resource.state === "failed" || (resource.state === "ready" && resource.updateError))
        updateFailed = true;
      if (resource.state !== "ready") continue;
      if (path === "/api/home" && validateHome(resource.value))
        freshness.push(...resource.value.instances.map((row) => row.freshness));
      else if (resource.value.freshness) freshness.push(resource.value.freshness);
    }
    return { freshness, updateFailed, pending: this.requests.size > 0 };
  }

  subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    listener();
    return () => {
      this.statusListeners.delete(listener);
    };
  }
  private notifyStatus() {
    for (const listener of this.statusListeners) listener();
  }

  /** Expose only accepted and currently observed archive pages to local navigation. */
  observed<T>(prefix: string): T[] {
    return [...this.observations.keys()]
      .filter((path) => path.startsWith(prefix))
      .flatMap((path) => {
        const resource = this.get<T>(path);
        return resource.state === "ready" ? [resource.value] : [];
      });
  }

  /** An active panel retains its own current value even when the revisit cache fills up. */
  get<T>(path: string): Resource<T> {
    return (this.observations.get(path)?.resource ?? this.snapshots.get(path) ?? loading) as Resource<T>;
  }

  /** Concurrent readers share an in-flight request unless a newer notice supersedes it. */
  read(path: string, revision: number, force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (
      this.scope &&
      (!this.scope.binding || this.bindingInvalid) &&
      path !== "/api/home" &&
      !this.isMain(path)
    )
      return Promise.resolve();
    const previous = this.requests.get(path);
    if (!force && previous && previous.revision >= revision) return previous.promise;
    this.cancel(path);
    const snapshot = this.snapshots.get(path);
    if (snapshot) this.remember(path, snapshot);
    if (this.get(path).state === "failed") this.publish(path, loading);
    const controller = new AbortController();
    const generation = ++this.generation;
    const promise = fetchResource(path, controller.signal).then((resource) => {
      if (this.requests.get(path)?.generation !== generation) return;
      this.requests.delete(path);
      if (resource.state === "ready") {
        const mismatch = this.mismatch(path, resource);
        const task = taskPath.exec(path.split("?")[0]);
        if (mismatch === "instance") {
          this.invalidateInstance(bindingFailure);
        } else if (mismatch === "resource") {
          this.invalidateResource(path, bindingFailure);
        } else if (task && !task[3] && !validateTaskDetail(resource.value)) {
          this.publishFailure(path, { message: "任务详情数据无效，请重试。", retryable: true });
        } else {
          if ((this.scope && this.isMain(path)) || (!this.scope && path === "/api/home")) {
            this.bindingInvalid = false;
            this.bindingRechecking = false;
          }
          this.readRevisions.set(resource, Math.max(revision, previous?.revision ?? revision));
          this.remember(path, resource);
          this.publish(path, resource);
        }
      } else if (resource.state === "failed") {
        this.publishFailure(path, resource.error);
      }
    });
    this.requests.set(path, {
      revision: Math.max(revision, previous?.revision ?? revision),
      generation,
      controller,
      promise,
    });
    this.notifyStatus();
    return promise;
  }

  retry(path: string, revision = 0): void {
    void this.read(path, revision, true);
  }

  /** Completion belongs to a single projected resource. Let its existing read finish before reconciling. */
  async complete(
    path: string,
    revision: number,
    current: () => boolean,
    refreshedAt?: string,
    instanceId?: string,
    instances?: Completion[],
  ): Promise<void> {
    const version = this.bindingVersion;
    let pending = this.requests.get(path);
    while (pending) {
      await pending.promise;
      if (!current() || this.disposed || version !== this.bindingVersion) return;
      pending = this.requests.get(path);
    }
    if (!current() || this.disposed || version !== this.bindingVersion) return;
    const resource = this.get<{ freshness?: { stale?: boolean; refreshed_at?: string | null } }>(path);
    if (resource.state !== "ready" || resource.updateError) return;
    const needsRead = (notice: Completion, freshness: typeof resource.value.freshness) => {
      if (!freshness) return false;
      if ((this.readRevisions.get(resource) ?? -1) >= notice.revision && !freshness.stale) return false;
      return (
        freshness.stale ||
        !notice.refreshedAt ||
        !freshness.refreshed_at ||
        freshness.refreshed_at < notice.refreshedAt
      );
    };
    if (path !== "/api/home") {
      if (needsRead({ revision, refreshedAt }, resource.value.freshness)) await this.read(path, revision);
      return;
    }
    const rows = (
      resource.value as { instances?: Array<{ id: string; freshness?: typeof resource.value.freshness }> }
    ).instances;
    let refresh = false;
    for (const notice of instances ?? [{ revision, refreshedAt, instanceId }]) {
      if (!notice.instanceId || (this.completedHome.get(notice.instanceId) ?? -1) >= notice.revision)
        continue;
      const freshness = rows?.find((row) => row.id === notice.instanceId)?.freshness;
      if (needsRead(notice, freshness)) refresh = true;
      this.completedHome.set(notice.instanceId, notice.revision);
    }
    if (refresh) await this.read(path, revision);
  }

  /** Authorize uncached image bytes with metadata accepted since the last binding invalidation. */
  async readMedia(path: string, metadataPath: string, signal: AbortSignal): Promise<Resource<Response>> {
    const metadata = this.get(metadataPath);
    const version = this.bindingVersion;
    const current = () =>
      !signal.aborted &&
      !this.disposed &&
      this.bindingVersion === version &&
      this.get(metadataPath) === metadata;
    if (!current() || metadata.state !== "ready" || metadata.updateError) return loading;
    // Invalidation clears the metadata. A fresh scoped read can authorize media during task recovery.
    if (!this.scope || this.mismatch(metadataPath, metadata))
      return { state: "failed", error: bindingFailure };
    try {
      const response = await fetch(path, {
        signal,
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
      });
      if (!current()) {
        void response.body?.cancel().catch(() => undefined);
        return loading;
      }
      if (!response.ok) {
        const error = await responseFailure(response);
        if (!current()) return loading;
        this.invalidateFailure(metadataPath, error);
        return { state: "failed", error };
      }
      const result = {
        state: "ready",
        value: response,
        binding: response.headers.get("X-Forge-Binding"),
      } as const;
      if (this.mismatch(path, result) === "instance") {
        void response.body?.cancel().catch(() => undefined);
        this.invalidateInstance(bindingFailure);
        return { state: "failed", error: bindingFailure };
      }
      return result;
    } catch {
      return { state: "failed", error: requestFailure() };
    }
  }

  /** Unobserved requests surrender publication rights, including responses that ignore abort. */
  subscribe(path: string, update: () => void): () => void {
    const observation = this.observations.get(path) ?? {
      listeners: new Set<() => void>(),
      resource: this.snapshots.get(path),
    };
    observation.listeners.add(update);
    this.observations.set(path, observation);
    this.notifyStatus();
    return () => {
      observation.listeners.delete(update);
      if (observation.listeners.size > 0) return;
      this.observations.delete(path);
      this.cancel(path);
      this.notifyStatus();
    };
  }

  /** Release all data and requests owned by an instance whose selection is no longer current. */
  dispose(): void {
    this.disposed = true;
    for (const path of this.requests.keys()) this.cancel(path);
    this.snapshots.clear();
    this.observations.clear();
    this.statusListeners.clear();
  }

  private cancel(path: string): void {
    const request = this.requests.get(path);
    this.requests.delete(path);
    request?.controller.abort();
  }

  private remember(path: string, resource: Ready<unknown>): void {
    this.snapshots.delete(path);
    this.snapshots.set(path, resource);
    if (this.snapshots.size > snapshotLimit) {
      const oldest = this.snapshots.keys().next();
      if (!oldest.done) this.snapshots.delete(oldest.value);
    }
  }

  private publish(path: string, resource: Resource<unknown>): void {
    const observation = this.observations.get(path);
    if (!observation) return;
    observation.resource = resource;
    for (const update of observation.listeners) update();
    this.notifyStatus();
  }

  private invalidate(matches: (path: string) => boolean, error: Failure): void {
    for (const path of this.requests.keys()) if (matches(path)) this.cancel(path);
    for (const path of this.snapshots.keys()) if (matches(path)) this.snapshots.delete(path);
    for (const path of this.observations.keys()) {
      if (matches(path)) this.publish(path, { state: "failed", error, invalidated: true });
    }
  }

  /** Withdraw the instance binding before notifying observers or refreshing registration. */
  private invalidateInstance(error: Failure, rechecking = false): void {
    this.bindingVersion += 1;
    if (!rechecking && (!this.bindingInvalid || this.bindingRechecking)) this.interactionVersion += 1;
    this.bindingInvalid = true;
    this.bindingRechecking = rechecking;
    if (!rechecking) this.homeRows.clear();
    this.invalidate(() => true, error);
  }

  /** A denied or mismatched task root also withdraws the task's dependent snapshots. */
  private invalidateResource(path: string, error: Failure): void {
    if (!this.scope && path === "/api/home") {
      this.invalidateInstance(error);
      return;
    }
    const task = taskPath.exec(path.split("?")[0]);
    if (task && (!task[3] || task[3] === "workflow"))
      this.invalidate((key) => this.inTask(key, task[1]), error);
    else this.invalidate((key) => key === path, error);
  }

  /** Apply authority failures to the same scope for JSON snapshots and their dependent bodies. */
  private invalidateFailure(path: string, error: Failure): boolean {
    const address = path.split("?")[0];
    const task = taskPath.exec(address);
    if (
      task &&
      (error.scope === "task" ||
        (error.status === 404 && !error.scope && (!task[3] || task[3] === "workflow")))
    ) {
      this.invalidate((key) => this.inTask(key, task[1]), error);
      return true;
    }
    if (error.scope === "session") {
      this.invalidate((key) => key.split("?")[0] === address, error);
      return true;
    }
    if (
      error.scope === "instance" ||
      error.status === 401 ||
      (error.status === 403 && error.scope !== "resource") ||
      error.code === "instance_offline" ||
      error.code === "registry_unavailable"
    ) {
      this.invalidateInstance(error);
      return true;
    }
    if (
      error.status === 403 ||
      error.status === 404 ||
      (task && (!task[3] || task[3] === "workflow") && !error.retryable)
    ) {
      this.invalidateResource(path, error);
      return true;
    }
    return false;
  }

  private publishFailure(path: string, error: Failure): void {
    if (this.invalidateFailure(path, error)) return;
    const current = this.get(path);
    if (current.state === "ready" && error.status !== 400) {
      this.publish(path, { ...current, updateError: error });
    } else {
      this.snapshots.delete(path);
      this.publish(path, { state: "failed", error });
    }
  }

  private inTask(path: string, base: string): boolean {
    const address = path.split("?")[0];
    return address === base || address.startsWith(`${base}/`);
  }

  private isMain(path: string): boolean {
    const address = path.split("?")[0];
    const task = taskPath.exec(address);
    return task ? !task[3] || task[3] === "workflow" : /\/(workspace|overview)$/.test(address);
  }

  withdraw(instanceId?: string, rechecking = false): void {
    if (instanceId && this.scope?.instanceId !== instanceId) {
      if (!this.scope && !rechecking) this.homeRows.delete(instanceId);
      const resource = this.get<unknown>("/api/home");
      if (resource.state === "ready" && validateHome(resource.value)) {
        const instances = resource.value.instances.map((row) =>
          row.id !== instanceId
            ? row
            : {
                ...row,
                online: false,
                unavailable_reason: "工作台当前不可用，正在重新读取。",
                active_task_count: null,
                archived_count: null,
                attention_count: null,
                active_tasks: null,
                health: {
                  status: "unknown",
                  issue_count: null,
                  hygiene_count: null,
                  hooks_trusted: null,
                  hooks_total: null,
                  top_issue: null,
                  runs_bytes: null,
                },
                freshness: { stale: true, refreshing: false, refreshed_at: null },
              },
        );
        this.cancel("/api/home");
        const next = { ...resource, value: { instances } };
        this.remember("/api/home", next);
        this.publish("/api/home", next);
        return;
      }
      this.invalidate((path) => path === "/api/home", bindingFailure);
      return;
    }
    this.invalidateInstance(bindingFailure, rechecking && (!this.scope || !!this.scope.binding));
  }

  /** Check the physical binding for every instance response and the embedded identities where available. */
  private mismatch(path: string, resource: Ready<unknown>): "instance" | "resource" | null {
    if (path === "/api/home") {
      if (!validateHome(resource.value)) return "resource";
      const rows = resource.value.instances;
      if (
        rows.some((row) => !row.binding) ||
        rows.map((row) => row.binding).join(",") !== (resource.binding ?? "") ||
        new Set(rows.map((row) => row.id)).size !== rows.length
      )
        return "resource";
      if (
        !this.bindingInvalid &&
        this.scope?.binding &&
        rows.find((row) => row.id === this.scope?.instanceId)?.binding !== this.scope.binding
      ) {
        this.invalidateInstance(bindingFailure);
      }
      if (!this.scope) {
        // Only the next accepted registry can confirm a continuous online row identity.
        const next = new Map<string, { binding: string; version: number }>();
        for (const row of rows) {
          if (row.online !== true) continue;
          const previous = this.homeRows.get(row.id);
          next.set(
            row.id,
            previous?.binding === row.binding
              ? previous
              : { binding: row.binding, version: ++this.homeRowSequence },
          );
        }
        this.homeRows = next;
      }
      return null;
    }
    if (!this.scope) return null;
    const { instanceId, root, binding } = this.scope;
    const address = path.split("?")[0];
    const base = instanceApi(instanceId);
    if (!resource.binding || (binding && resource.binding !== binding) || !address.startsWith(`${base}/`))
      return "instance";
    if (address === `${base}/blueprint` && !validateBlueprint(resource.value)) return "resource";
    if (address === `${base}/archived` && !validateArchived(resource.value)) return "resource";
    if (address === `${base}/overview` || address === `${base}/workspace`) {
      const instance = (resource.value as Overview | null)?.instance;
      if (
        instance?.id !== instanceId ||
        typeof instance.root !== "string" ||
        (root && instance.root !== root)
      )
        return "instance";
      if (address === `${base}/workspace` && !validateWorkspace(resource.value)) return "resource";
      this.scope.root = instance.root;
    }
    const task = taskPath.exec(address);
    if (!task) {
      if (!binding && this.isMain(path)) this.scope.binding = resource.binding;
      return null;
    }
    if (
      (!task[3] || task[3] === "workflow") &&
      (resource.value as TaskDetail | null)?.task?.task_id !== decodeURIComponent(task[2])
    )
      return "resource";
    if (task[3] === "workflow" && !validateWorkflow(resource.value)) return "resource";
    if (!binding && this.isMain(path)) this.scope.binding = resource.binding;
    if (!this.scope.binding) return "instance";
    if (
      task[3] === "sessions" &&
      (resource.value as SessionList | null)?.task_id !== decodeURIComponent(task[2])
    )
      return "resource";
    return null;
  }
}

export const SnapshotContext = createContext<SnapshotClient | null>(null);

/** Read the current path immediately and revalidate on mount, path changes, or live notices. */
export function useResource<T>(path: string | null, revision = 0, completion?: Completion) {
  const shared = useContext(SnapshotContext);
  const client = useMemo(() => shared ?? new SnapshotClient(), [shared]);
  const [, setUpdates] = useState(0);
  useLayoutEffect(() => {
    if (!path) return;
    return client.subscribe(path, () => setUpdates((count) => count + 1));
  }, [client, path]);
  useLayoutEffect(() => {
    if (path) void client.read(path, revision);
  }, [path, revision, client]);
  useLayoutEffect(() => {
    if (!path || !completion) return;
    let current = true;
    void client.complete(
      path,
      completion.revision,
      () => current,
      completion.refreshedAt,
      completion.instanceId,
      completion.instances,
    );
    return () => {
      current = false;
    };
  }, [path, completion?.revision, completion?.refreshedAt, completion?.instanceId, client]);

  return {
    resource: path ? client.get<T>(path) : loading,
    retry() {
      if (path) client.retry(path, revision);
    },
  };
}

export const instanceApi = (instanceId: string) => `/api/instances/${encodeURIComponent(instanceId)}`;
export const taskApi = (instanceId: string, taskId: string) =>
  `${instanceApi(instanceId)}/tasks/${encodeURIComponent(taskId)}`;
export const instanceHref = (instanceId: string) => `/w/${encodeURIComponent(instanceId)}`;
export const costHref = (instanceId: string) => `${instanceHref(instanceId)}/cost`;
export const taskHref = (instanceId: string, taskId: string) =>
  `${instanceHref(instanceId)}/tasks/${encodeURIComponent(taskId)}`;
