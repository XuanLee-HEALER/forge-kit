import { listActiveApprovedRunbooks, type TagPushTarget } from "../ledger/runbook";
import { Ledger } from "../ledger/store";
import type { RunbookActions, RunbookRecord } from "../ledger/types";

export type ApprovedRunbookEntry = { record: RunbookRecord; actions: RunbookActions };

export function loadApprovedRunbooksForSession(
  workbenchRoot: string, sessionId?: string | null, tagPush?: TagPushTarget,
): ApprovedRunbookEntry[] {
  if (!sessionId?.trim()) return [];
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(workbenchRoot, tagPush ? { readonly: true, busyTimeoutMs: 500 } : undefined);
    return listActiveApprovedRunbooks(ledger, sessionId, tagPush);
  } catch {
    return [];
  } finally {
    ledger?.closeDb();
  }
}
