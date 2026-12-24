import { readAttentionRows } from "../../ledger/ui-queries/attention";
import type { ReadLedger } from "./ledger-reader";
export type { Attention } from "../../ledger/ui-queries/attention";

/** Read pending items for the overview or full approval and blocker history for a task. */
export function attentionRows(ledger: ReadLedger, taskId?: string) {
  return readAttentionRows(ledger.db, taskId);
}
