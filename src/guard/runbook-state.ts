import { canonicalRepoPath } from "../workbench/config";
import { isOid, withinProcessDeadline } from "../git/git";
import { listActiveApprovedRunbooks, type TagPushTarget } from "../ledger/delivery/runbook";
import { Ledger } from "../ledger/store";
import {
  checkActiveOrdinaryRunbookScope,
  checkOrdinaryRunbookScope,
} from "../ledger/delivery/runbook-ordinary";
import {
  sha256String,
  type RunbookActions,
  type RunbookAfterMergeTagAction,
  type RunbookRecord,
} from "../ledger/base/types";

export type ApprovedRunbookEntry = { record: RunbookRecord; actions: RunbookActions };

export function loadApprovedRunbooksForSession(
  workbenchRoot: string,
  sessionId?: string | null,
  tagPush?: TagPushTarget,
  deadline = Date.now() + 500,
): ApprovedRunbookEntry[] {
  if (!sessionId?.trim()) return [];
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(
      workbenchRoot,
      tagPush ? { readonly: true, busyTimeoutMs: busyTimeout(deadline) } : undefined,
    );
    const opened = ledger;
    return tagPush
      ? withinProcessDeadline(deadline, () => listActiveApprovedRunbooks(opened, sessionId, tagPush))
      : listActiveApprovedRunbooks(opened, sessionId);
  } catch {
    return [];
  } finally {
    ledger?.closeDb();
  }
}

/** Recheck hosted evidence only after a SQL command matches a scoped grant. */
export function checkApprovedSqlRunbook(root: string, entry: ApprovedRunbookEntry) {
  if (!entry.actions.ordinary_scope || !entry.actions.prs.length) return true;
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(root, { readonly: true, busyTimeoutMs: 500 });
    checkActiveOrdinaryRunbookScope(ledger, entry.record, entry.actions);
    return true;
  } catch {
    return false;
  } finally {
    ledger?.closeDb();
  }
}

export type DeferredTagApproval = { id: string; hash: string; action: RunbookAfterMergeTagAction };
type RegisteredTag = { active: boolean; approved: DeferredTagApproval[] };

function busyTimeout(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Tag registration lookup timed out");
  return Math.min(remaining, 500);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const digest = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const oid = (value: unknown) => typeof value === "string" && isOid(value);
const nonempty = (value: unknown) => typeof value === "string" && value.length > 0;

function validDeferred(action: Record<string, unknown>) {
  return (
    action.remote === "origin" &&
    nonempty(action.resource) &&
    digest(action.origin_hash) &&
    oid(action.base_oid) &&
    Array.isArray(action.prs) &&
    action.prs.length > 0 &&
    action.prs.every(
      (pr) =>
        record(pr) &&
        Number.isSafeInteger(pr.number) &&
        Number(pr.number) > 0 &&
        nonempty(pr.task_id) &&
        nonempty(pr.branch) &&
        oid(pr.head) &&
        record(pr.scope) &&
        pr.scope.head === pr.head &&
        oid(pr.scope.fork) &&
        digest(pr.scope.tree_diff_sha256) &&
        Array.isArray(pr.scope.commits) &&
        pr.scope.commits.length > 0 &&
        pr.scope.commits.every(
          (commit) =>
            record(commit) &&
            oid(commit.oid) &&
            oid(commit.tree) &&
            Array.isArray(commit.parents) &&
            commit.parents.length >= 1 &&
            commit.parents.length <= 2 &&
            commit.parents.every(oid) &&
            (commit.patch_id === undefined || oid(commit.patch_id)),
        ),
    )
  );
}

// A successfully scanned snapshot can establish absence. Lookup failures and
// malformed rows must never grant the ordinary non-production tag path.
export function readTagRegistrations(
  root: string,
  repo: string,
  session: string | null | undefined,
  deadline: number,
  runbookId?: string,
) {
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(root, { readonly: true, busyTimeoutMs: busyTimeout(deadline) });
    const result = new Map<string, RegisteredTag>();
    const rows = runbookId
      ? ledger.db.query<RunbookRecord, [string]>("SELECT * FROM runbooks WHERE runbook_id = ?").all(runbookId)
      : ledger.db.query<RunbookRecord, []>("SELECT * FROM runbooks").iterate();
    for (const row of rows) {
      busyTimeout(deadline);
      if (
        !["PENDING", "APPROVED", "COMPLETED", "REVOKED"].includes(row.status) ||
        typeof row.actions_json !== "string" ||
        row.actions_json.length > 32 * 1024 * 1024 ||
        sha256String(row.actions_json) !== row.actions_hash
      )
        throw new Error("Invalid runbook integrity");
      const actions: unknown = JSON.parse(row.actions_json);
      if (!record(actions)) throw new Error("Invalid runbook actions");
      // One deferred wave may register multiple tags. Recheck its binding at most once.
      let scopeReady: boolean | undefined;
      const waveReady = () => {
        if (
          ledger!
            .getRunbook(row.runbook_id)
            ?.task_ids.some((id) => ledger!.getTask(id)?.status === "ABANDONED")
        )
          return false;
        if (!Object.hasOwn(actions, "ordinary_scope")) return true;
        if (scopeReady !== undefined) return scopeReady;
        try {
          const opened = ledger!;
          withinProcessDeadline(deadline, () => {
            const task_ids = row.task_id ? [row.task_id] : [];
            const plan = actions as unknown as RunbookActions;
            // The initial registration scan is local. Only the selected grant is redeemed here.
            if (runbookId) checkActiveOrdinaryRunbookScope(opened, { ...row, task_ids }, plan);
            else checkOrdinaryRunbookScope(opened, task_ids, plan);
          });
          return (scopeReady = true);
        } catch {
          return (scopeReady = false);
        }
      };
      for (const key of ["tags", "after_merge_tags"] as const) {
        if (!Object.hasOwn(actions, key)) continue;
        const list = actions[key];
        if (!Array.isArray(list)) throw new Error("Invalid runbook tag actions");
        for (const action of list) {
          const deferred = key === "after_merge_tags";
          if (
            !record(action) ||
            typeof action.repo !== "string" ||
            !action.repo ||
            typeof action.tag !== "string" ||
            !action.tag ||
            !(deferred ? validDeferred(action) : nonempty(action.sha))
          )
            throw new Error("Invalid runbook tag action");
          if (!deferred || canonicalRepoPath(root, action.repo) !== repo) continue;
          const tag = action.tag;
          const registration = result.get(tag) ?? { active: false, approved: [] };
          registration.active ||=
            row.status === "PENDING" ||
            (row.status === "APPROVED" && Date.parse(row.expires_at ?? "") > Date.now());
          if (
            !Object.hasOwn(actions, "exact") &&
            row.status === "APPROVED" &&
            !row.revoked_at &&
            !row.completed_at &&
            session?.trim() &&
            row.approved_session_id === session.trim() &&
            Date.parse(row.expires_at ?? "") > Date.now() &&
            waveReady()
          )
            registration.approved.push({
              id: row.runbook_id,
              hash: row.actions_hash,
              action: action as unknown as RunbookAfterMergeTagAction,
            });
          result.set(tag, registration);
        }
      }
    }
    busyTimeout(deadline);
    return { kind: "ok" as const, tags: result };
  } catch {
    return { kind: "error" as const };
  } finally {
    ledger?.closeDb();
  }
}
