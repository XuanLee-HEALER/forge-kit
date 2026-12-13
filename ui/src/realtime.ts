import { useEffect, useState } from "preact/hooks";
import type { Instance, Topic } from "./contracts";

export type Connection = "connecting" | "connected" | "reconnecting" | "closed";
type Notice = Topic | "snapshot.required";
type Revisions = Partial<Record<Notice, number>>;

interface LiveState {
  binding: string;
  status: Connection;
  connectionRevision: number;
  general: Revisions;
  broadcast: Revisions;
  focused: { taskId: string; revisions: Revisions } | null;
  initialized: boolean;
}

const topics: Topic[] = ["ledger.milestone", "approval.changed", "instance.health", "session.activity"];

function initialState(binding: string): LiveState {
  return {
    binding,
    status: "connecting",
    connectionRevision: 0,
    general: {},
    broadcast: {},
    focused: null,
    initialized: false,
  };
}

/** One EventSource per binding, with native replay and revisions scoped to the current task. */
export function useLive(
  instance: Instance | undefined,
  taskId: string | undefined,
  refreshRegistry: () => void,
) {
  const id = instance?.id;
  const observedTask = id ? taskId : undefined;
  const key = JSON.stringify([id, instance?.root, observedTask]);
  const [state, setState] = useState<LiveState>(() => initialState(""));
  useEffect(() => {
    setState(initialState(key));
    let live = true;
    let disconnected = false;
    let sequence = 0;
    const params = id ? new URLSearchParams({ instance: id }) : null;
    if (observedTask) params?.set("task", observedTask);
    const source = new EventSource(params ? `/api/events?${params}` : "/api/events");
    source.onopen = () => {
      if (!live) return;
      setState((current) => ({
        ...current,
        status: "connected",
        connectionRevision:
          current.connectionRevision + Number(disconnected && current.status !== "connected"),
        initialized: true,
      }));
    };
    source.onerror = () => {
      disconnected = true;
      if (!live) return;
      const closed = source.readyState === EventSource.CLOSED;
      if (closed && id) refreshRegistry();
      setState((current) => ({
        ...current,
        status: closed ? "closed" : "reconnecting",
        connectionRevision: current.connectionRevision + Number(current.status === "connected"),
        initialized: true,
      }));
    };
    source.addEventListener("registry.updated", () => {
      if (live) refreshRegistry();
    });
    for (const topic of [...topics, "snapshot.required"] as const) {
      source.addEventListener(topic, (event) => {
        if (!live) return;
        let data: { instance_id: string | null; task_id?: unknown; reason?: string };
        try {
          data = JSON.parse((event as MessageEvent<string>).data);
        } catch {
          return;
        }
        if (!data || data.instance_id !== (id ?? null)) return;
        if (topic === "snapshot.required" || topic === "instance.health") refreshRegistry();
        // The first open reads modules after observation is installed. Refresh only the pre-stream list here.
        if (topic === "snapshot.required" && data.reason === "initial" && !disconnected) return;
        if (!id) return;
        const affectedTask = typeof data.task_id === "string" ? data.task_id : null;
        if (topic === "session.activity" && (!observedTask || affectedTask !== observedTask)) return;
        const next = ++sequence;
        setState((current) => {
          const previous = current.focused?.taskId === observedTask ? current.focused : null;
          return {
            ...current,
            general: { ...current.general, [topic]: next },
            broadcast: affectedTask === null ? { ...current.broadcast, [topic]: next } : current.broadcast,
            focused:
              observedTask && affectedTask === observedTask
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
  }, [key, id, observedTask, refreshRegistry]);

  const current = state.binding === key ? state : undefined;
  return {
    status: current?.status ?? "connecting",
    initialized: current?.initialized ?? false,
    connectionRevision: current?.connectionRevision ?? 0,
    revision(watched: readonly Topic[], requestedTask?: string) {
      if (!current) return 0;
      const focused = requestedTask === current.focused?.taskId ? current.focused?.revisions : undefined;
      const scope = requestedTask === undefined ? current.general : current.broadcast;
      return Math.max(
        scope["snapshot.required"] ?? 0,
        focused?.["snapshot.required"] ?? 0,
        ...watched.map((topic) => Math.max(scope[topic] ?? 0, focused?.[topic] ?? 0)),
      );
    },
  };
}
