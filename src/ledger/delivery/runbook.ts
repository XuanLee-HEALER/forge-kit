import { runbookApprovalFacts, type ApprovalCheck } from "../base/approval-facts";
import {
  checkDeliveryDefinition,
  pinCheckouts,
  remoteBranch,
  type ExactPlan,
} from "../delivery-plan/ship-actions";
import { inspectPr } from "../delivery-plan/pr";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { checkStagePin } from "./stage-observation";
import {
  checkedActions,
  requireActionReceipts,
  detail,
  inspect,
  observe,
  type ReleaseLedger,
} from "../release-checks/release-inspection";
import { checkoutEnvironment, runProcess, withinProcessDeadline } from "../../git/git";
import { canonicalRepoPath } from "../../workbench/config";
import type { TaskReader } from "../task-queries/queries";
import { hasProductionTag } from "./runbook-readiness";
import {
  checkActiveOrdinaryRunbookScope,
  checkApprovedOrdinaryRunbookPrs,
  checkOrdinaryRunbookScope,
  checkPendingOrdinaryRunbook,
  checkNativeOrdinaryRunbook,
  checkNativeOrdinaryScope,
} from "./runbook-ordinary";
import { withImmediateTx } from "../base/transactions";
import {
  canonicalJson,
  nowIso,
  sha256String,
  type LedgerReader,
  type RunbookActions,
  type RunbookRecord,
  type RunbookStatus,
} from "../base/types";
import { sha256File } from "../../shared/path";
import { requireRunbookDelivery } from "./runbook-create";
export { normalizeKubectlTokens, type RunbookCreateParams, createRunbook } from "./runbook-create";

type RunbookRow = Omit<RunbookRecord, "task_ids">;

function readRunbook(row: RunbookRow): RunbookRecord {
  let task_ids = row.task_id ? [row.task_id] : [];
  try {
    const actions = JSON.parse(row.actions_json) as RunbookActions;
    if (Array.isArray(actions.task_ids) && actions.task_ids.every((id) => typeof id === "string" && !!id))
      task_ids = actions.task_ids;
  } catch {
    // Authorization paths separately validate action integrity and shape.
  }
  return { ...row, task_ids };
}

export function getRunbook(ledger: LedgerReader, runbook_id: string): RunbookRecord | null {
  const row = ledger.db
    .query<RunbookRow, [string]>("SELECT * FROM runbooks WHERE runbook_id = ?")
    .get(runbook_id.trim().toLowerCase());
  return row && readRunbook(row);
}

export function listRunbooks(ledger: LedgerReader, status?: RunbookStatus): RunbookRecord[] {
  if (status) {
    return ledger.db
      .query<RunbookRow, [RunbookStatus]>(
        "SELECT * FROM runbooks WHERE status = ? ORDER BY created_at DESC LIMIT 50",
      )
      .all(status)
      .map(readRunbook);
  }
  return ledger.db
    .query<RunbookRow, []>("SELECT * FROM runbooks ORDER BY created_at DESC LIMIT 50")
    .all()
    .map(readRunbook);
}

/** Verify registered SQL inputs without executing them or modifying the ledger. */
export function checkRunbookSql(id: string, actions: RunbookActions) {
  for (const sf of actions.sql_files ?? []) {
    const diskHash = sha256File(sf.path);
    if (!diskHash || diskHash !== sf.sha256)
      throw new Error(
        `Runbook ${id} SQL file changed on disk since creation (${sf.path}); recreate runbook before approving`,
      );
  }
}

/** Check only the hosted versions fixed by the exact operation, within the caller's deadline. */
function checkExactRemoteTargets(ledger: LedgerReader, task: string, plan: ExactPlan) {
  const rows = ledger.getTaskRepos(task);
  for (const action of plan.actions) {
    if (action.kind !== "push" && action.kind !== "pr") continue;
    const row = rows.find(({ repo }) => repo === action.repo);
    if (!row) throw new Error("Missing checkout for " + action.repo);
    const { dir } = resolveTaskCheckout(ledger.workbenchRoot, row);
    if (action.kind === "push") {
      if (remoteBranch(dir, action.ref) !== action.baseOid)
        throw new Error("Remote branch drifted: " + action.ref);
      continue;
    }
    const gh = process.env.FORGE_GH_BIN || "gh";
    const pr = inspectPr(dir, row.branch, String(action.number), process.env, undefined, {
      bin: gh,
      baseOid: true,
    });
    if (
      pr.state !== "OPEN" ||
      pr.url !== action.url ||
      pr.headRefOid !== action.head ||
      pr.baseRefName !== action.base ||
      pr.baseRefOid !== action.baseOid
    )
      throw new Error("PR destination or version drifted");
    const url = new URL(action.url);
    const repo = url.pathname.split("/").slice(1, 3).join("/");
    const target = runProcess(
      [
        gh,
        "api",
        "--hostname",
        url.host,
        "repos/" + repo + "/git/ref/heads/" + encodeURIComponent(action.base),
        "--jq",
        ".object.sha",
      ],
      { cwd: dir, env: checkoutEnvironment() },
    );
    if (target.code || target.stdout.trim() !== action.baseOid)
      throw new Error("Cannot verify approved PR target ref");
  }
}

/** Check the native approval inputs against live checkout pins, fixed remote versions, files and stage definitions. */
export function checkNativeRunbookInputs(
  ledger: LedgerReader,
  record: Pick<RunbookRecord, "runbook_id" | "task_id">,
  actions: RunbookActions & { exact?: ExactPlan },
) {
  const root = ledger.workbenchRoot;
  checkRunbookSql(record.runbook_id, actions);
  if (actions.exact) {
    if (
      !record.task_id ||
      canonicalJson(pinCheckouts(ledger, record.task_id)) !== canonicalJson(actions.exact.pins)
    )
      throw new Error("Approved commit or remote changed");
    checkDeliveryDefinition(root, actions.exact);
    for (const action of actions.exact.actions) {
      if (action.kind === "stage") checkStagePin(root, action);
    }
    checkExactRemoteTargets(ledger, record.task_id, actions.exact);
  }
}

/** Bind the pending plan to the caller's human approval after checking its live evidence. */
export function approveRunbookFromUserPrompt(
  ledger: ReleaseLedger,
  params: {
    runbook_id: string;
    session_id: string;
    ttl_minutes?: number;
  },
  deadline = Date.now() + 4500,
  check?: ApprovalCheck,
): { record: RunbookRecord; actions: RunbookActions; releaseId?: string } {
  return withinProcessDeadline(deadline, () => {
    const id = params.runbook_id.trim().toLowerCase();
    const sessionId = params.session_id.trim();
    if (!sessionId) throw new Error("Cannot approve runbook without valid session_id");

    const ttlMin = Math.min(120, Math.max(5, params.ttl_minutes ?? 30));

    const linked = () =>
      ledger.db
        .query<{ release_id: string }, [string]>("SELECT release_id FROM releases WHERE runbook_id=?")
        .get(id)?.release_id;
    const releaseId = linked();
    const pending = ledger.getRunbook(id);
    if (pending?.status !== "PENDING") throw new Error("Runbook is not PENDING: " + id);
    const observations = releaseId ? observe(ledger, detail(ledger, releaseId), deadline) : null;
    if (sha256String(pending.actions_json) !== pending.actions_hash)
      throw new Error(`Runbook ${id} integrity check failed (actions_hash mismatch)`);
    const pendingActions = JSON.parse(pending.actions_json) as RunbookActions;
    if (check && !releaseId) checkNativeOrdinaryRunbook(ledger, pending, pendingActions);
    else checkPendingOrdinaryRunbook(ledger, pending, pendingActions);

    return withImmediateTx(ledger.db, () => {
      const rb = ledger.getRunbook(id);
      if (!rb) throw new Error(`Runbook not found: ${id}`);
      if (rb.status !== "PENDING") {
        throw new Error(`Runbook ${id} is ${rb.status} and cannot be approved`);
      }
      if (sha256String(rb.actions_json) !== rb.actions_hash) {
        throw new Error(`Runbook ${id} integrity check failed (actions_hash mismatch)`);
      }
      if (linked() !== releaseId || rb.actions_hash !== pending.actions_hash)
        throw new Error("Runbook binding changed");
      if (releaseId && observations) {
        const release = detail(ledger, releaseId);
        if (release.status !== "VERIFIED" || release.runbook_id !== id)
          throw new Error("Release is not VERIFIED");
        const checked = inspect(ledger, releaseId, observations, deadline);
        if (!checked.ok) throw new Error(checked.errors.join("\n"));
        checkedActions(checked, rb);
      }
      const actions = JSON.parse(rb.actions_json) as RunbookActions;
      const taskIds = releaseId ? detail(ledger, releaseId).items.map((item) => item.task_id) : rb.task_ids;
      requireRunbookDelivery(ledger, taskIds, actions, sessionId);
      if (check && !releaseId) checkNativeOrdinaryScope(ledger, rb, actions);
      else checkOrdinaryRunbookScope(ledger, taskIds, actions);
      if (check) checkNativeRunbookInputs(ledger, rb, actions);
      else checkRunbookSql(id, actions);

      check?.("runbook", runbookApprovalFacts(ledger, rb), ledger.db);
      const nowMs = Date.now();
      if (nowMs >= deadline) throw new Error("Runbook approval verification timed out");
      const approvedAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ttlMin * 60_000).toISOString();
      ledger.db
        .query(
          `UPDATE runbooks
             SET status = 'APPROVED', approved_at = ?, approved_session_id = ?, expires_at = ?
             WHERE runbook_id = ?`,
        )
        .run(approvedAt, sessionId, expiresAt, id);

      ledger.db
        .query("UPDATE releases SET status='APPROVED', updated_at=? WHERE runbook_id=? AND status='VERIFIED'")
        .run(approvedAt, id);
      return { record: ledger.getRunbook(id)!, actions, releaseId };
    });
  });
}

export type TagPushTarget = { repo: string; tag: string; commit: string; originHash: string };

function matchesTagPush(
  ledger: LedgerReader,
  actions: RunbookActions & { exact?: ExactPlan },
  target: TagPushTarget,
) {
  if (
    !actions.tags?.some(
      (action) =>
        (action.remote ?? "origin") === "origin" &&
        canonicalRepoPath(ledger.workbenchRoot, action.repo) === target.repo &&
        action.tag.replace(/^refs\/tags\//, "") === target.tag &&
        action.sha === target.commit,
    )
  )
    return false;
  if (actions.ordinary_scope)
    return actions.ordinary_scope.repos.some(
      ({ repo, head, origin_hash }) =>
        repo === target.repo && head === target.commit && origin_hash === target.originHash,
    );
  if (!Object.hasOwn(actions, "exact")) return true;
  const plan = actions.exact;
  return (
    !!plan?.actions.some(
      (action) =>
        action.kind === "tag" &&
        action.repo === target.repo &&
        action.tag === target.tag &&
        action.head === target.commit,
    ) &&
    plan.pins.some(
      (pin) => pin.repo === target.repo && pin.head === target.commit && pin.originHash === target.originHash,
    )
  );
}

/** Return usable session approvals, ignoring grants whose scoped versions or readiness have drifted. */
export function listActiveApprovedRunbooks(
  ledger: TaskReader,
  session_id: string,
  tagPush?: TagPushTarget,
): Array<{ record: RunbookRecord; actions: RunbookActions }> {
  const sid = session_id.trim();
  if (!sid) return [];
  const now = nowIso();
  const rows = ledger.db
    .query(
      `SELECT * FROM runbooks
         WHERE status = 'APPROVED' AND approved_session_id = ? AND expires_at > ?
         ORDER BY approved_at DESC`,
    )
    .all(sid, now) as RunbookRow[];
  const out: Array<{ record: RunbookRecord; actions: RunbookActions }> = [];
  const hasExactBindings = !!ledger.db
    .query("SELECT 1 FROM sqlite_master WHERE name='exact_ship_envelopes'")
    .get();
  for (const r of rows) {
    if (sha256String(r.actions_json) !== r.actions_hash) continue;
    // The exact executor owns this authorization. It cannot be used as a
    // generic grant by shell hooks or an unrelated database session.
    if (
      hasExactBindings &&
      ledger.db.query("SELECT 1 FROM exact_ship_envelopes WHERE runbook_id=?").get(r.runbook_id)
    )
      continue;
    try {
      const actions = JSON.parse(r.actions_json) as RunbookActions & { exact?: ExactPlan };
      if (
        tagPush
          ? !(Date.parse(r.expires_at ?? "") > Date.parse(now)) || !matchesTagPush(ledger, actions, tagPush)
          : Object.hasOwn(actions, "exact")
      )
        continue;
      const record = readRunbook(r);
      const releaseId = ledger.db
        .query<{ release_id: string }, [string]>("SELECT release_id FROM releases WHERE runbook_id=?")
        .get(r.runbook_id)?.release_id;
      requireRunbookDelivery(
        ledger,
        releaseId ? detail(ledger, releaseId).items.map((item) => item.task_id) : record.task_ids,
        actions,
        sid,
      );
      if (actions.ordinary_scope) {
        if (tagPush) checkActiveOrdinaryRunbookScope(ledger, record, actions);
        else checkOrdinaryRunbookScope(ledger, record.task_ids, actions);
        if (Date.parse(r.expires_at ?? "") <= Date.now()) continue;
      }
      out.push({ record, actions });
    } catch {
      // Ignore malformed
    }
  }
  return out;
}

/** Settle the applicable approved plan without changing the task or its attachments. */
export function completeRunbook(ledger: ReleaseLedger, runbook_id: string): RunbookRecord {
  const id = runbook_id.trim().toLowerCase();
  const approved = ledger.getRunbook(id);
  let verifiedHash: string | undefined;
  // Observe hosted state before taking the writer lock. The transaction rechecks the local binding.
  if (approved?.status === "APPROVED" && sha256String(approved.actions_json) === approved.actions_hash) {
    const actions = JSON.parse(approved.actions_json) as RunbookActions;
    if (actions.ordinary_scope) {
      const snapshot = checkOrdinaryRunbookScope(ledger, approved.task_ids, actions);
      if (snapshot) checkApprovedOrdinaryRunbookPrs(snapshot);
      verifiedHash = approved.actions_hash;
    }
  }
  return withImmediateTx(ledger.db, () => {
    const rb = ledger.getRunbook(id);
    if (!rb) throw new Error(`Runbook not found: ${id}`);
    if (rb.status === "COMPLETED") return rb;
    const envelope = ledger.db
      .query<{ envelope_id: string }, [string]>(
        "SELECT envelope_id FROM exact_ship_envelopes WHERE runbook_id=?",
      )
      .get(id);
    if (envelope)
      throw new Error(
        "Fast-track runbooks complete through verified action receipts. Use forge ship run --envelope " +
          envelope.envelope_id,
      );
    if (rb.status === "REVOKED") {
      throw new Error(`Cannot complete REVOKED runbook: ${id}`);
    }
    if (sha256String(rb.actions_json) !== rb.actions_hash)
      throw new Error(`Runbook ${id} integrity check failed (actions_hash mismatch)`);
    const actions = JSON.parse(rb.actions_json) as RunbookActions;
    if (Object.hasOwn(actions, "exact"))
      throw new Error(
        "Prepare and approve a fast-track envelope for this exact runbook before executing its actions.",
      );
    if (rb.status !== "APPROVED" && actions.ordinary_scope)
      throw new Error("Scoped runbook requires human approval before completion: " + id);
    if (actions.ordinary_scope && rb.actions_hash !== verifiedHash)
      throw new Error("Runbook approval changed during completion: " + id);
    checkOrdinaryRunbookScope(ledger, rb.task_ids, actions);
    if (rb.status !== "APPROVED" && actions.after_merge_tags?.length)
      throw new Error("After-merge tag runbook requires human approval before completion: " + id);
    if (
      rb.task_ids.length &&
      rb.status !== "APPROVED" &&
      hasProductionTag(ledger.workbenchRoot, actions.tags)
    )
      throw new Error("Production tag runbook requires human approval before completion: " + id);
    const linked = ledger.db
      .query<{ release_id: string }, [string]>("SELECT release_id FROM releases WHERE runbook_id=?")
      .get(id);
    requireRunbookDelivery(
      ledger,
      linked ? detail(ledger, linked.release_id).items.map((item) => item.task_id) : rb.task_ids,
      actions,
    );
    if (linked) {
      if (!rb.approved_at) throw new Error("Release runbook requires human approval");
      requireActionReceipts(ledger, linked.release_id, rb);
    }
    const ts = nowIso();
    ledger.db
      .query("UPDATE runbooks SET status = 'COMPLETED', completed_at = ? WHERE runbook_id = ?")
      .run(ts, id);
    return ledger.getRunbook(id)!;
  });
}

export function revokeRunbook(
  ledger: LedgerReader,
  runbook_id: string,
  session?: string,
  check?: ApprovalCheck,
): RunbookRecord {
  const id = runbook_id.trim().toLowerCase();
  return withImmediateTx(ledger.db, () => {
    const rb = ledger.getRunbook(id);
    if (!rb) throw new Error(`Runbook not found: ${id}`);
    const active = ledger.db
      .query<{ approved_session_id: string }, [string]>(
        "SELECT e.approved_session_id FROM fast_track_envelopes e JOIN exact_ship_envelopes b ON e.envelope_id=b.envelope_id WHERE b.runbook_id=? AND e.status='ACTIVE'",
      )
      .get(id);
    if (active && session !== active.approved_session_id)
      throw new Error("Use the approving root session to revoke this active authorization");
    check?.("runbook", runbookApprovalFacts(ledger, rb), ledger.db);
    const ts = nowIso();
    ledger.db
      .query("UPDATE runbooks SET status = 'REVOKED', revoked_at = ? WHERE runbook_id = ?")
      .run(ts, id);
    ledger.db
      .query("UPDATE releases SET status='VERIFIED', updated_at=? WHERE runbook_id=? AND status='APPROVED'")
      .run(ts, id);
    return ledger.getRunbook(id)!;
  });
}
