import type { TaskRecord } from "./types";

/** Only terminal tasks qualify for retention cleanup. */
export function isPrunableStatus(status: unknown): boolean {
  return status === "CLOSED" || status === "CANCELLED" || status === "ABANDONED";
}

/** Reject a task that has changed since the cleanup scan, including a reopened and reclosed task. */
export function samePrunableTask(expected: TaskRecord, current: TaskRecord | null): boolean {
  return isPrunableStatus(current?.status) && sameCleanupTask(expected, current);
}

/** Compare cleanup task identity, including OPEN tasks and changes to ledger history. */
export function sameCleanupTask(expected: TaskRecord, current: TaskRecord | null): boolean {
  return (
    current !== null &&
    current.task_id === expected.task_id &&
    current.created_at === expected.created_at &&
    current.status === expected.status &&
    current.closed_at === expected.closed_at &&
    current.updated_at === expected.updated_at &&
    current.tip_hash === expected.tip_hash
  );
}
