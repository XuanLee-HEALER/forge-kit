import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Instance, Topic } from "./contracts";
import type { Completion } from "./client";

export type Connection = "connecting" | "connected" | "reconnecting" | "closed";
type Notice = Topic | "snapshot.required";
type Revisions = Partial<Record<Notice, number>>;

interface LiveState {
  binding: string;
  stream: string;
  status: Connection;
  connectionRevision: number;
  revalidationRevision: number;
  general: Revisions;
  broadcast: Revisions;
  focused: { taskId: string; revisions: Revisions } | null;
  overviewCompletion?: Completion;
  taskCompletion: (Completion & { taskId: string }) | null;
}

const topics: Topic[] = ["ledger.milestone", "approval.changed", "instance.health", "session.activity"];

function initialState(binding: string, stream: string): LiveState {
  return {
    binding,
    stream,
    status: "connecting",
    connectionRevision: 0,
    revalidationRevision: 0,
    general: {},
    broadcast: {},
    focused: null,
    taskCompletion: null,
  };
}

/** Observe the current task scope and publish monotonic revisions across stream handoffs. */
export function useLive(
  instance: (Instance & { binding: string }) | undefined,
  taskId: string | undefined,
  refreshRegistry: () => void,
) {
  const id = instance?.id;
  const observedTask = id ? taskId : undefined;
  const binding = JSON.stringify([id, instance?.root, instance?.binding]);
  const stream = JSON.stringify([binding, observedTask]);
  const sequence = useRef(0);
  const parentId = useRef<string | null>(null);
  const [state, setState] = useState<LiveState>(() => initialState(binding, stream));
  useLayoutEffect(() => {
    setState((current) =>
      current.binding === binding
        ? { ...current, stream, status: "connecting", focused: null, taskCompletion: null }
        : initialState(binding, stream),
    );
    let live = true;
    let disconnected = false;
    let initialHealth = true;
    const params = id ? new URLSearchParams({ instance: id }) : null;
    if (observedTask) params?.set("task", observedTask);
    const source = new EventSource(params ? `/api/events?${params}` : "/api/events");
    source.onopen = () => {
      if (!live) return;
      const connectionRevision = ++sequence.current;
      setState((current) => ({
        ...current,
        status: "connected",
        connectionRevision,
        revalidationRevision: connectionRevision,
      }));
    };
    source.onerror = () => {
      if (!live) return;
      disconnected = true;
      const closed = source.readyState === EventSource.CLOSED;
      if (closed && id) refreshRegistry();
      const connectionRevision = ++sequence.current;
      setState((current) => ({
        ...current,
        status: closed ? "closed" : "reconnecting",
        connectionRevision,
      }));
    };
    source.addEventListener("registry.updated", () => {
      if (live) refreshRegistry();
    });
    source.addEventListener("readmodel.updated", (event) => {
      if (!live || !id) return;
      let data: { instance_id?: unknown; resource?: unknown; task_id?: unknown; refreshed_at?: unknown };
      try {
        data = JSON.parse((event as MessageEvent<string>).data);
      } catch {
        return;
      }
      if (!data || data.instance_id !== id) return;
      if (
        data.resource !== "overview" &&
        !(data.resource === "task" && observedTask && data.task_id === observedTask)
      )
        return;
      const revision = ++sequence.current;
      const completion = {
        revision,
        refreshedAt: typeof data.refreshed_at === "string" ? data.refreshed_at : undefined,
      };
      setState((current) =>
        data.resource === "overview"
          ? { ...current, overviewCompletion: completion }
          : { ...current, taskCompletion: { taskId: observedTask!, ...completion } },
      );
    });
    for (const topic of [...topics, "snapshot.required"] as const) {
      source.addEventListener(topic, (event) => {
        if (!live) return;
        let data: {
          instance_id: string | null;
          task_id?: unknown;
          parent_task_id?: unknown;
          reason?: string;
          available?: unknown;
        };
        try {
          data = JSON.parse((event as MessageEvent<string>).data);
        } catch {
          return;
        }
        if (!data || data.instance_id !== (id ?? null)) return;
        if (topic === "snapshot.required" || topic === "instance.health") refreshRegistry();
        // Open already covers the gap before the first subscription was established.
        if (topic === "snapshot.required" && data.reason === "initial" && !disconnected) return;
        if (topic === "instance.health" && initialHealth) {
          initialHealth = false;
          if (data.available === true && !disconnected) return;
        }
        if (!id) return;
        const affectedTask = typeof data.task_id === "string" ? data.task_id : null;
        if (topic === "session.activity" && (!observedTask || affectedTask !== observedTask)) return;
        const related =
          topic === "ledger.milestone" &&
          affectedTask !== null &&
          (data.parent_task_id === observedTask || affectedTask === parentId.current);
        const next = ++sequence.current;
        setState((current) => {
          const previous = current.focused?.taskId === observedTask ? current.focused : null;
          return {
            ...current,
            general: { ...current.general, [topic]: next },
            broadcast: affectedTask === null ? { ...current.broadcast, [topic]: next } : current.broadcast,
            focused:
              observedTask && (affectedTask === observedTask || related)
                ? { taskId: observedTask, revisions: { ...previous?.revisions, [topic]: next } }
                : previous,
          };
        });
      });
    }
    return () => {
      live = false;
      source.close();
    };
  }, [binding, stream, id, observedTask, refreshRegistry]);

  const current = state.binding === binding ? state : undefined;
  const connectionRevision = current?.connectionRevision ?? 0;
  return {
    parentId,
    status: current?.stream === stream ? current.status : "connecting",
    connectionRevision,
    overviewCompletion: current?.overviewCompletion,
    taskCompletion:
      current?.taskCompletion?.taskId === observedTask ? (current?.taskCompletion ?? undefined) : undefined,
    revision(watched: readonly Topic[], requestedTask?: string, includeConnection = true) {
      if (!current) return 0;
      const focused = requestedTask === current.focused?.taskId ? current.focused?.revisions : undefined;
      const scope = requestedTask === undefined ? current.general : current.broadcast;
      return Math.max(
        includeConnection ? (current.revalidationRevision ?? 0) : 0,
        scope["snapshot.required"] ?? 0,
        focused?.["snapshot.required"] ?? 0,
        ...watched.map((topic) => Math.max(scope[topic] ?? 0, focused?.[topic] ?? 0)),
      );
    },
  };
}
