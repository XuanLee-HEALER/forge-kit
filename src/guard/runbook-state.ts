import { canonicalRepoPath } from "../config";
import type { ExactPlan } from "../ledger/ship-actions";
import { Ledger } from "../ledger/store";
import { nowIso, sha256String, type RunbookActions, type RunbookRecord } from "../ledger/types";

export type ApprovedRunbookEntry = { record: RunbookRecord; actions: RunbookActions };

export function loadApprovedRunbooksForSession(
  workbenchRoot: string,
  sessionId?: string | null,
): ApprovedRunbookEntry[] {
  const sid = (sessionId ?? "").trim();
  if (!sid) return [];
  const ledger = new Ledger(workbenchRoot);
  try {
    return ledger.listActiveApprovedRunbooks(sid);
  } catch {
    return [];
  } finally {
    ledger.closeDb();
  }
}

export function hasApprovedTag(
  workbenchRoot: string, sessionId: string | null | undefined,
  target: { repo: string; tag: string; commit: string; originHash: string },
): boolean {
  const sid = sessionId?.trim();
  if (!sid) return false;
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(workbenchRoot, { readonly: true, busyTimeoutMs: 500 });
    const now = nowIso();
    const db = ledger.db;
    const rows = db.query<RunbookRecord, [string, string]>(
      "SELECT * FROM runbooks WHERE status='APPROVED' AND approved_session_id=? AND expires_at>?",
    ).all(sid, now);
    const hasBindings = db.query("SELECT 1 FROM sqlite_master WHERE name='exact_ship_envelopes'").get();
    return rows.some(row => {
      if (!(Date.parse(row.expires_at ?? "") > Date.parse(now)) || sha256String(row.actions_json) !== row.actions_hash)
        return false;
      if (hasBindings && db.query("SELECT 1 FROM exact_ship_envelopes WHERE runbook_id=?").get(row.runbook_id))
        return false;
      try {
        const actions = JSON.parse(row.actions_json) as RunbookActions & { exact?: ExactPlan };
        if (!actions.tags?.some(action =>
          (action.remote ?? "origin") === "origin" && canonicalRepoPath(workbenchRoot, action.repo) === target.repo &&
          action.tag.replace(/^refs\/tags\//, "") === target.tag && action.sha === target.commit)) return false;
        if (!Object.hasOwn(actions, "exact")) return true;
        const plan = actions.exact;
        return !!plan?.actions.some(action => action.kind === "tag" && action.repo === target.repo &&
          action.tag === target.tag && action.head === target.commit) &&
          plan.pins.some(pin => pin.repo === target.repo && pin.head === target.commit && pin.originHash === target.originHash);
      } catch { return false; }
    });
  } catch { return false; }
  finally { ledger?.closeDb(); }
}
