import { useEffect, useRef, useState } from "react";
import type { Completion } from "./client";
import type { Topic } from "./contracts";
export type Connection = "connecting" | "connected" | "reconnecting" | "closed";
type Notice = Topic | "snapshot.required" | "registry.updated";
type Data = {
  instance_id?: string | null;
  task_id?: string;
  parent_task_id?: string;
  resource?: string;
  refreshed_at?: string;
  reason?: string;
  available?: boolean;
};
type RecordNotice = Data & { revision: number; topic: Notice | "readmodel.updated" };
const topics: Topic[] = ["ledger.milestone", "approval.changed", "instance.health", "session.activity"];
function decode(event: Event): Data | undefined {
  try {
    const value = JSON.parse((event as MessageEvent<string>).data);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    if (value.instance_id != null && typeof value.instance_id !== "string") return;
    for (const field of ["task_id", "parent_task_id", "resource", "refreshed_at", "reason"]) {
      if (value[field] != null && typeof value[field] !== "string") return;
    }
    if (value.available != null && typeof value.available !== "boolean") return;
    return value;
  } catch {
    return;
  }
}

/** Maintain the global connection independently from the current route. */
export function useLive(
  id: string | undefined,
  taskId: string | undefined,
  invalidate: (instanceId?: string, rechecking?: boolean) => void,
  sessions = false,
) {
  const sequence = useRef(0);
  const parentId = useRef<string | null>(null);
  const onInvalidate = useRef(invalidate);
  onInvalidate.current = invalidate;
  const [status, setStatus] = useState<Connection>("connecting");
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [sessionObservation, setSessionObservation] = useState<{
    instanceId: string;
    taskId: string;
    revision: number;
  }>();
  const [records, setRecords] = useState<Map<string, RecordNotice>>(() => new Map());
  const receive = (topic: RecordNotice["topic"], data: Data) => {
    const revision = ++sequence.current;
    const key = JSON.stringify([topic, data.instance_id, data.task_id, data.resource, data.parent_task_id]);
    setRecords((previous) => {
      const next = new Map(previous);
      next.delete(key);
      next.set(key, { ...data, revision, topic });
      if (next.size > 256) next.delete(next.keys().next().value!);
      return next;
    });
  };
  useEffect(() => {
    const source = new EventSource("/api/events");
    const observedHealth = new Set<string>();
    source.onopen = () => {
      setStatus("connected");
      setConnectionRevision(++sequence.current);
    };
    source.onerror = () => setStatus(source.readyState === EventSource.CLOSED ? "closed" : "reconnecting");
    for (const topic of [...topics, "registry.updated", "snapshot.required", "readmodel.updated"] as const)
      source.addEventListener(topic, (event) => {
        const data = decode(event);
        if (!data || (topic === "snapshot.required" && data.reason === "initial")) return;
        if (topic === "instance.health" && data.instance_id && !observedHealth.has(data.instance_id)) {
          observedHealth.add(data.instance_id);
          // The initial successful health sample is covered by the connection refresh.
          if (data.available === true) return;
        }
        if (topic === "registry.updated" || (topic === "instance.health" && data.available === false))
          onInvalidate.current(data.instance_id ?? undefined, topic === "registry.updated");
        receive(topic, data);
      });
    return () => source.close();
  }, []);
  useEffect(() => {
    if (!sessions || !id || !taskId) return;
    const source = new EventSource(`/api/events?${new URLSearchParams({ instance: id, task: taskId })}`);
    const refresh = () => receive("session.activity", { instance_id: id, task_id: taskId });
    let reconnecting = false;
    let observed = false;
    const releaseTree = () => setSessionObservation({ instanceId: id, taskId, revision: ++sequence.current });
    source.onerror = () => {
      // Allow the visible tree to load if observation fails. Revalidate when it becomes ready.
      if (!observed && !reconnecting) releaseTree();
      reconnecting = true;
    };
    source.onopen = () => {
      if (observed && reconnecting) refresh();
    };
    source.addEventListener("snapshot.required", (event) => {
      const data = decode(event);
      if (!data || (data.instance_id && data.instance_id !== id) || (data.task_id && data.task_id !== taskId))
        return;
      if (!observed) {
        // The server sends this snapshot only after the task's session observer is installed.
        // Wait for it before the first tree read so no activity can fall into the subscription gap.
        observed = true;
        releaseTree();
      } else if (data.reason !== "initial") refresh();
    });
    source.addEventListener("session.activity", (event) => {
      const data = decode(event);
      if (data?.instance_id === id && data.task_id === taskId) receive("session.activity", data);
    });
    return () => {
      source.close();
      setSessionObservation(undefined);
    };
  }, [sessions, id, taskId]);
  const matches = (record: RecordNotice, requestedTask?: string) =>
    (!id || !record.instance_id || record.instance_id === id) &&
    (!requestedTask ||
      !record.task_id ||
      record.task_id === requestedTask ||
      record.parent_task_id === requestedTask ||
      record.task_id === parentId.current);
  const completion = (resource: string): Completion | undefined => {
    const matching = [...records.values()]
      .reverse()
      .filter(
        (record) =>
          record.topic === "readmodel.updated" &&
          record.resource === resource &&
          (resource === "home" || !id || record.instance_id === id) &&
          ((resource !== "workflow" && resource !== "task") || record.task_id === taskId),
      );
    const latest = matching[0];
    return (
      latest && {
        revision: latest.revision,
        refreshedAt: latest.refreshed_at,
        instanceId: latest.instance_id ?? undefined,
        instances:
          resource === "home"
            ? matching.map((record) => ({
                revision: record.revision,
                refreshedAt: record.refreshed_at,
                instanceId: record.instance_id ?? undefined,
              }))
            : undefined,
      }
    );
  };
  return {
    parentId,
    status,
    connectionRevision,
    sessionObservationRevision:
      sessions &&
      sessionObservation &&
      sessionObservation.instanceId === id &&
      sessionObservation.taskId === taskId
        ? sessionObservation.revision
        : undefined,
    completion,
    taskCompletion: completion("task"),
    overviewCompletion: completion("overview"),
    homeRevision: Math.max(
      connectionRevision,
      ...[...records.values()]
        .filter((record) => record.topic !== "readmodel.updated" && record.topic !== "session.activity")
        .map((record) => record.revision),
    ),
    revision(watched: readonly Topic[], requestedTask?: string, includeConnection = true) {
      return Math.max(
        includeConnection ? connectionRevision : 0,
        ...[...records.values()]
          .filter(
            (record) =>
              matches(record, requestedTask) &&
              (record.topic === "snapshot.required" ||
                record.topic === "registry.updated" ||
                watched.includes(record.topic as Topic)),
          )
          .map((record) => record.revision),
      );
    },
  };
}
