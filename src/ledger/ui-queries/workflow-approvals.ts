import type { Database } from "bun:sqlite";
import { listRiskWaivers } from "../review-facts/risk-waivers-read";
import { listWaivers } from "../review-facts/baseline-waivers-read";

/** Project only pending waiver approvals using their authoritative event replay. */
export function pendingWorkflowWaivers(db: Database, taskId: string) {
  const timestamp = db.query<{ ts: string }, [string, number]>(
    "SELECT ts FROM events WHERE task_id=? AND seq=?",
  );
  const pending = [
    ...listRiskWaivers({ db }, { task: taskId }).map((waiver) => ({ kind: "risk_waiver" as const, waiver })),
    ...listWaivers({ db }, { task: taskId }).map((waiver) => ({ kind: "baseline_waiver" as const, waiver })),
  ];
  return pending
    .filter(({ waiver }) => waiver.status === "PENDING")
    .map(({ kind, waiver }) => ({
      kind,
      id: waiver.waiver_id,
      task_id: taskId,
      status: waiver.status,
      title: waiver.reason,
      ts: timestamp.get(taskId, waiver.created_seq)?.ts ?? null,
    }));
}
