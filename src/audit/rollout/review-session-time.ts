import { findSessionFiles, mergedRecords } from "./rollout-files";
import { timestamp, turnId } from "./rollout-record";

const starts = new Set(["task_started", "turn_started"]);
const completions = new Set(["task_complete", "task_completed", "turn_completed"]);

/** Measure a captured review only when all observed turn boundaries pair in order for one session. */
export function reviewSessionTime(sessionId: string) {
  const files = findSessionFiles(sessionId);
  const identity = files[0]?.id?.toLowerCase();
  if (!identity || files.some((file) => file.id?.toLowerCase() !== identity)) return;
  let complete = true;
  const records = mergedRecords(files, (message) => {
    if (message !== "Duplicate rollout files") complete = false;
  });
  if (!complete) return;

  let active: { id: string | null; at: string } | undefined;
  let started_at: string | undefined;
  let completed_at: string | undefined;
  const completedTurns = new Set<string>();
  const requested = sessionId.toLowerCase();
  for (const { type, ts, payload } of records) {
    const kind = type === "event_msg" && typeof payload.type === "string" ? payload.type : "";
    if (type !== "session_meta" && !starts.has(kind) && !completions.has(kind) && kind !== "turn_aborted")
      continue;
    // session_meta.session_id may identify the parent conversation, not this review thread.
    const identities =
      type === "session_meta"
        ? [payload.id ?? payload.thread_id ?? payload.session_id]
        : [payload.thread_id, payload.session_id];
    if (
      identities.some(
        (value) =>
          typeof value === "string" && value.toLowerCase() !== identity && value.toLowerCase() !== requested,
      )
    )
      return;

    const id = turnId(payload);
    if (starts.has(kind)) {
      const at = timestamp(payload.started_at) ?? ts;
      if (active || !at || (completed_at && at < completed_at) || (id && completedTurns.has(id))) return;
      active = { id, at };
      started_at ??= at;
    } else if (completions.has(kind)) {
      const at = timestamp(payload.completed_at) ?? ts;
      const reportedStart = timestamp(payload.started_at);
      if (
        !active ||
        id !== active.id ||
        !at ||
        at < active.at ||
        (reportedStart && reportedStart !== active.at)
      )
        return;
      completed_at = at;
      if (id) completedTurns.add(id);
      active = undefined;
    } else if (kind === "turn_aborted") return;
  }
  if (!active && started_at && completed_at) {
    return { started_at, completed_at, duration_ms: Date.parse(completed_at) - Date.parse(started_at) };
  }
}
