import type { LedgerReader } from "../base/types";

export function availableHandoffs(ledger: LedgerReader) {
  return ledger.db
    .query<{ task_id: string }, []>(
      `SELECT h.task_id FROM task_handoffs h JOIN tasks t USING(task_id)
    WHERE t.status='HANDED_OFF' AND NOT EXISTS (
      SELECT 1 FROM release_items i JOIN releases r USING(release_id)
      WHERE i.task_id=h.task_id AND i.ledger_tip=h.ledger_tip AND r.status IN ('DRAFT','VERIFIED','APPROVED')
    ) ORDER BY h.task_id`,
    )
    .all()
    .map((row) => row.task_id);
}
