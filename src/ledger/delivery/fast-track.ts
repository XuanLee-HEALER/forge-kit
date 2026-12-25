import { withinProcessDeadline } from "../../git/git";
import { checkNativeRunbookInputs } from "./runbook";
import { fastTrackApprovalFacts, type ApprovalCheck } from "../base/approval-facts";
import type { ExactPlan } from "../delivery-plan/ship-actions";
import { requireChildShipPlan } from "../child-policy/child-delivery";
import { randomBytes } from "node:crypto";
import { canonicalRepoPath, loadShipPolicy, shipGlob } from "../../workbench/config";
import { matchesGlob } from "../../shared/path";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import { canonicalJson, nowIso, sha256String } from "../base/types";
import {
  type Endpoint,
  type Envelope,
  envelope,
  type Binding,
  findExactBinding,
  exactRunbook,
  scopeHash,
  taskSnapshot,
  ceiling,
  validateActionCeiling,
  frontDefinition,
  taskPreparations,
  preparedScope,
  validateScope,
} from "./fast-track-scope";
export {
  type Endpoint,
  type Envelope,
  envelope,
  findExactBinding,
  exactBinding,
  exactRunbook,
  preparedScope,
  requireChildEnvelope,
  validateScope,
} from "./fast-track-scope";

export function trackEvent(
  ledger: ReleaseLedger,
  e: Pick<Envelope, "task_id" | "envelope_id">,
  type: string,
  data: Record<string, unknown> = {},
  session?: string,
) {
  return appendEventInTx(ledger.db, {
    task_id: e.task_id,
    event_type: type,
    actor: session ? "user" : "tool",
    session_id: session,
    payload: { envelope_id: e.envelope_id, ...data },
  });
}
export function shipReceipts(ledger: ReleaseLedger, id: string) {
  return ledger.db
    .query<
      {
        action_index: number;
        action_hash: string;
        status: string;
        owner_pid: number;
        observation: string | null;
        created_at: string;
        confirmed_at: string | null;
      },
      [string]
    >("SELECT * FROM ship_action_receipts WHERE envelope_id=? ORDER BY action_index")
    .all(id);
}
function revoke(ledger: ReleaseLedger, e: Envelope, reason: string, session?: string) {
  if (!["PENDING", "ACTIVE"].includes(e.status)) throw new Error("Envelope is " + e.status);
  if (e.status === "ACTIVE" && (!session || session !== e.approved_session_id))
    throw new Error(
      `Active authorization requires revocation from the approving root session: send the entire message "快轨撤销 ${e.envelope_id}". Inspect any claimed receipt and its target.`,
    );
  ledger.db
    .query(
      "UPDATE fast_track_envelopes SET status='REVOKED',updated_at=?,degraded_reason=? WHERE envelope_id=?",
    )
    .run(nowIso(), reason, e.envelope_id);
  const delivery = shipReceipts(ledger, e.envelope_id);
  const notice = delivery.some((item) => item.status === "claimed")
    ? "An approved item may be in flight. Inspect the target and the recorded receipts."
    : undefined;
  trackEvent(ledger, e, "FAST_TRACK_REVOKED", { reason, delivery, ...(notice && { notice }) }, session);
  return { ...envelope(ledger, e.envelope_id), delivery, notice };
}
export function humanFastTrack(
  ledger: ReleaseLedger,
  id: string,
  session: string,
  approve: boolean,
  check?: ApprovalCheck,
) {
  return withImmediateTx(ledger.db, () => {
    const e = envelope(ledger, id);
    if (!session.trim()) throw new Error("Missing root session");
    if (!approve) {
      check?.("fast_track", fastTrackApprovalFacts(ledger, e), ledger.db);
      return revoke(ledger, e, "Human revocation", session);
    }
    if (e.status !== "PENDING") throw new Error("Envelope is " + e.status);
    validateScope(ledger, e, session);
    const rb =
      preparedScope(ledger, e).anchor.mode === "frozen-scope-v1" ? undefined : exactRunbook(ledger, e).rb;
    if (
      rb &&
      rb.status !== "PENDING" &&
      !(
        rb.status === "APPROVED" &&
        rb.approved_session_id === session &&
        Date.parse(rb.expires_at!) > Date.now()
      )
    )
      throw new Error("Runbook is unavailable or belongs to another approval");
    if (check && rb)
      withinProcessDeadline(Date.now() + 4500, () =>
        checkNativeRunbookInputs(ledger, rb, JSON.parse(rb.actions_json)),
      );
    check?.("fast_track", fastTrackApprovalFacts(ledger, e), ledger.db);
    const now = Date.now(),
      approved = new Date(now).toISOString(),
      expires = new Date(
        Math.min(now + 60000 * e.ttl_minutes, rb?.expires_at ? Date.parse(rb.expires_at) : Infinity),
      ).toISOString();
    if (rb?.status === "PENDING")
      ledger.db
        .query(
          "UPDATE runbooks SET status='APPROVED',approved_session_id=?,approved_at=?,expires_at=? WHERE runbook_id=? AND status='PENDING'",
        )
        .run(session, approved, expires, rb.runbook_id);
    ledger.db
      .query(
        "UPDATE fast_track_envelopes SET status='ACTIVE',approved_session_id=?,approved_at=?,expires_at=?,updated_at=? WHERE envelope_id=?",
      )
      .run(session, approved, expires, approved, id);
    trackEvent(ledger, e, "FAST_TRACK_APPROVED", { scope_hash: e.scope_hash, expires_at: expires }, session);
    return envelope(ledger, id);
  });
}
export function fastTrackStatus(ledger: ReleaseLedger, id?: string, task?: string) {
  if (
    !ledger.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fast_track_envelopes'").get()
  )
    return [];
  const hasBindings = Boolean(
    ledger.db.query("SELECT 1 FROM sqlite_master WHERE name='exact_ship_envelopes'").get(),
  );
  const preparations = new Map<string, ReturnType<typeof taskPreparations>>();
  return ledger.db
    .query<Envelope, [string | null, string | null, string | null, string | null]>(
      "SELECT * FROM fast_track_envelopes WHERE (? IS NULL OR envelope_id=?) AND (? IS NULL OR task_id=?) ORDER BY created_at",
    )
    .all(id ?? null, id ?? null, task ?? null, task ?? null)
    .map((row) => {
      if (!hasBindings) return row;
      const binding = findExactBinding(ledger, row.envelope_id);
      if (binding) return { ...row, ...binding, receipts: shipReceipts(ledger, row.envelope_id) };
      let prepared = preparations.get(row.task_id);
      if (!prepared) {
        prepared = taskPreparations(ledger, row.task_id);
        preparations.set(row.task_id, prepared);
      }
      const scope = prepared.get(row.envelope_id)?.anchor;
      if (scope?.mode === "frozen-scope-v1")
        return {
          ...row,
          mode: scope.mode,
          endpoint: scope.endpoint,
          max_files_changed: scope.max_files_changed,
          max_lines_changed: scope.max_lines_changed,
        };
      return row;
    });
}

export function revokeFastTrack(ledger: ReleaseLedger, id: string | undefined, reason?: string) {
  if (!id) throw new Error("Expected task or envelope ID");
  return withImmediateTx(ledger.db, () =>
    revoke(ledger, envelope(ledger, id), reason ?? "Operator revocation"),
  );
}

export function prepareFastTrack(
  ledger: ReleaseLedger,
  id: string | undefined,
  v: {
    to?: string;
    paths?: string;
    repos?: string;
    ttl?: string;
    runbook?: string;
  },
) {
  if (!id) throw new Error("Expected task or envelope ID");
  return withImmediateTx(ledger.db, () => {
    const { policy, hash } = loadShipPolicy(ledger.workbenchRoot);
    const endpoint = v.to || ledger.getTask(id)?.endpoint;
    if (!endpoint) throw new Error("Missing delivery endpoint");
    const rb = v.runbook !== undefined ? ledger.getRunbook(v.runbook) : null;
    if (
      v.runbook !== undefined &&
      (!rb ||
        rb.task_id !== id ||
        !["APPROVED", "PENDING"].includes(rb.status) ||
        rb.actions_hash !== sha256String(rb.actions_json))
    )
      throw new Error("Expected an exact runbook for this task");
    const plan: ExactPlan | undefined = rb && JSON.parse(rb.actions_json).exact;
    const target_endpoint: Endpoint = ["pr", "push"].includes(endpoint) ? "pr" : "prod";
    let binding: Binding;
    if (rb) {
      if (!plan?.actions.length || plan.endpoint !== endpoint)
        throw new Error("Runbook must bind the requested endpoint");
      validateActionCeiling(policy, target_endpoint, plan);
      requireChildShipPlan(ledger, id, plan);
      binding = { runbook_id: rb.runbook_id, actions_hash: rb.actions_hash, endpoint };
    } else {
      ceiling(policy, target_endpoint);
      const definition = frontDefinition(ledger, id, endpoint);
      if (target_endpoint !== "prod" && definition.commands.length)
        throw new Error("Deployment requires production authorization");
      binding = { runbook_id: "", actions_hash: sha256String(canonicalJson(definition)), endpoint };
    }
    const snap = taskSnapshot(ledger, id);
    const repos =
      v.repos === undefined
        ? snap.repos
        : [
            ...new Set(v.repos.split(",").map((r) => canonicalRepoPath(ledger.workbenchRoot, r.trim()))),
          ].sort();
    if (repos.some((r) => !snap.repos.includes(r))) throw new Error("Unattached repository in scope");
    const paths = [...new Set((v.paths ?? "").split(",").map(shipGlob))].sort();
    for (const path of paths) {
      const probe = path
        .replace(/^\.\//, "")
        .toLowerCase()
        .replace(/\*+|\?/g, "example");
      if (
        !/[a-z0-9_.-]/i.test(path) ||
        policy.forbidden_paths.some(
          (f) => matchesGlob(probe, f.toLowerCase()) || matchesGlob(probe + "/example", f.toLowerCase()),
        )
      )
        throw new Error("Forbidden or unrestricted path scope: " + path);
    }
    const ttl = v.ttl === undefined ? policy.default_ttl_minutes : Number(v.ttl);
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > policy.default_ttl_minutes)
      throw new Error("TTL exceeds policy bounds");
    const e = {
      envelope_id: "ft-" + Date.now() + "-" + randomBytes(6).toString("hex"),
      task_id: id,
      target_endpoint,
      allowed_repos_json: canonicalJson(repos),
      allowed_path_globs_json: canonicalJson(paths),
      spec_hashes_json: snap.spec_hashes_json,
      freeze_seq: snap.freeze_seq,
      policy_hash: hash,
    };
    const scope = scopeHash(e, binding),
      ts = nowIso();
    ledger.db
      .query(
        "INSERT INTO fast_track_envelopes(envelope_id,task_id,status,target_endpoint,allowed_repos_json,allowed_path_globs_json,spec_hashes_json,freeze_seq,base_shas_json,policy_hash,scope_hash,ttl_minutes,created_at,updated_at) VALUES(?,?,'PENDING',?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        e.envelope_id,
        id,
        target_endpoint,
        e.allowed_repos_json,
        e.allowed_path_globs_json,
        e.spec_hashes_json,
        e.freeze_seq,
        snap.base_shas_json,
        hash,
        scope,
        ttl,
        ts,
        ts,
      );
    if (rb)
      ledger.db
        .query(
          "INSERT INTO exact_ship_envelopes(envelope_id,runbook_id,actions_hash,endpoint) VALUES (?,?,?,?)",
        )
        .run(e.envelope_id, rb.runbook_id, rb.actions_hash, endpoint);
    trackEvent(ledger, e, "FAST_TRACK_PREPARED", {
      ...binding,
      node_authorization: true,
      ...(!rb && { mode: "frozen-scope-v1" }),
      scope_hash: scope,
      base_shas_json: snap.base_shas_json,
      max_files_changed: policy.max_files_changed,
      max_lines_changed: policy.max_lines_changed,
      ttl_minutes: ttl,
    });
    return {
      ...envelope(ledger, e.envelope_id),
      endpoint,
      runbook_id: rb?.runbook_id,
      actions: plan?.actions,
      max_files_changed: policy.max_files_changed,
      max_lines_changed: policy.max_lines_changed,
      approval: "快轨批准 " + e.envelope_id,
    };
  });
}
