export const relayEventType = "SESSION_RELAY_RECORDED";

const parentChanges = new Set([
  "TASK_OPENED",
  "TASK_REOPENED",
  "TASK_RESUMED",
  "TASK_CLOSED",
  "TASK_CANCELLED",
  "TASK_ABANDONED",
  "HANDOFF_RECORDED",
  "REPO_ATTACHED",
  "REPO_DETACHED",
  "COMMIT_RECORDED",
]);

const memoryChanges = new Set([
  ...parentChanges,
  relayEventType,
  "ENDPOINT_UPDATED",
  "TASK_RETARGETED",
  "PHASE_STARTED",
  "PHASE_CHECKPOINTED",
  "PHASE_PIVOTED",
  "SPEC_CONFIRMED",
  "SPEC_FROZEN",
  "SPEC_AMENDED",
  "DECISION_RECORDED",
  "DECISION_LOCKED",
  "DECISION_SUPERSEDED",
  "BLOCKER_OPENED",
  "BLOCKER_CLOSED",
  "EVIDENCE_CAPTURED",
  "CHILD_ABSORBED",
  "CHILD_DISCARDED",
]);

export type MemoryChange = { taskId: string; includeParent: boolean; childId?: string };

/** Identify event effects on the task and the memory of its related tasks. */
export function memoryChange(event: {
  task_id: string;
  event_type: string;
  payload: Record<string, unknown>;
}): MemoryChange | undefined {
  const { task_id, event_type, payload } = event;
  if (!memoryChanges.has(event_type)) return;
  const childId =
    (event_type === "CHILD_ABSORBED" || event_type === "CHILD_DISCARDED") &&
    typeof payload.child_id === "string"
      ? payload.child_id
      : undefined;
  return { taskId: task_id, includeParent: parentChanges.has(event_type), childId };
}
