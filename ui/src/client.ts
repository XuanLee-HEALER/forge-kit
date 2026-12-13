import { createContext } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import type { Overview, SessionList, TaskDetail } from "./contracts";

interface Failure {
  message: string;
  retryable: boolean;
  code?: string;
}

export type Resource<T> =
  | { state: "loading" }
  | { state: "ready"; value: T }
  | { state: "failed"; error: Failure };

const loading = { state: "loading" } as const;

async function fetchResource<T>(path: string, signal: AbortSignal): Promise<Resource<T>> {
  try {
    const response = await fetch(path, { signal });
    const body = await response.json();
    if (response.ok) return { state: "ready", value: body as T };
    const message = typeof body?.error?.message === "string" ? body.error.message : "请求未完成";
    return {
      state: "failed",
      error: {
        message,
        retryable: body?.error?.retryable ?? true,
        code: typeof body?.error?.code === "string" ? body.error.code : undefined,
      },
    };
  } catch {
    return { state: "failed", error: { message: "无法读取观测服务，请检查连接后重试。", retryable: true } };
  }
}

interface SharedRequest {
  revision: number;
  promise: Promise<Resource<unknown>>;
}

/** Share snapshots by route and revision; dispose invalidates every request for the old route. */
export class SnapshotClient {
  private requests = new Map<string, SharedRequest>();
  private pending = new Set<AbortController>();
  private subscribers = new Map<string, Set<() => void>>();

  constructor(private scope: { instanceId: string; root: string; taskId?: string }) {}

  read<T>(path: string, revision: number): Promise<Resource<T>> {
    const previous = this.requests.get(path);
    if (previous && previous.revision >= revision) return previous.promise as Promise<Resource<T>>;
    const controller = new AbortController();
    this.pending.add(controller);
    const promise = fetchResource<T>(path, controller.signal)
      .then((resource): Resource<T> => {
        if (resource.state !== "ready" || this.matchesScope(path, resource.value)) return resource;
        return {
          state: "failed",
          error: { message: "工作台或任务已变化，请重新选择后重试。", retryable: true },
        };
      })
      .finally(() => {
        this.pending.delete(controller);
      });
    this.requests.set(path, { revision, promise });
    return promise;
  }

  retry(path: string): void {
    const revision = this.requests.get(path)?.revision ?? 0;
    this.requests.delete(path);
    void this.read(path, revision);
    for (const update of this.subscribers.get(path) ?? []) update();
  }

  subscribe(path: string, update: () => void): () => void {
    const subscribers = this.subscribers.get(path) ?? new Set();
    subscribers.add(update);
    this.subscribers.set(path, subscribers);
    return () => {
      subscribers.delete(update);
      if (subscribers.size === 0) this.subscribers.delete(path);
    };
  }

  dispose(): void {
    for (const controller of this.pending) controller.abort();
    this.pending.clear();
    this.requests.clear();
    this.subscribers.clear();
  }

  private matchesScope(path: string, value: unknown): boolean {
    const { instanceId, root, taskId } = this.scope;
    if (path === instanceApi(instanceId) + "/overview") {
      const instance = (value as Overview | null)?.instance;
      return instance?.id === instanceId && instance.root === root;
    }
    if (taskId && path === taskApi(instanceId, taskId)) {
      return (value as TaskDetail | null)?.task?.task_id === taskId;
    }
    if (taskId && path === `${taskApi(instanceId, taskId)}/sessions`) {
      return (value as SessionList | null)?.task_id === taskId;
    }
    return true;
  }
}

export const SnapshotContext = createContext<SnapshotClient | null>(null);

/** Read one revision of a GET endpoint; ignore responses from a superseded request or route. */
export function useResource<T>(path: string | null, revision = 0, shared = false) {
  const client = useContext(SnapshotContext);
  const [attempt, setAttempt] = useState(0);
  const increment = () => setAttempt((count) => count + 1);
  const key = JSON.stringify([path, revision, attempt]);
  const [result, setResult] = useState<{ key: string; resource: Resource<T> }>({
    key,
    resource: loading,
  });
  useEffect(() => {
    if (shared && path && client) return client.subscribe(path, () => setAttempt((count) => count + 1));
  }, [client, path, shared]);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const promise =
      shared && client ? client.read<T>(path, revision) : fetchResource<T>(path, controller.signal);
    void promise.then((resource) => {
      if (!controller.signal.aborted) setResult({ key, resource });
    });
    return () => controller.abort();
  }, [path, revision, attempt, client, shared, key]);

  return {
    resource: result.key === key ? result.resource : loading,
    retry() {
      if (shared && path && client) client.retry(path);
      else increment();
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
