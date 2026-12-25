import { existsSync } from "node:fs";
import {
  approvalFingerprint,
  fastTrackApprovalFacts,
  hasApprovalTable,
  type PendingKind,
  runbookApprovalFacts,
  specApprovalFacts,
} from "../ledger/base/approval-facts";
import { ledgerDbPath, sha256String, type RunbookActions } from "../ledger/base/types";
import { readBreakGlassFromDb } from "../ledger/break-glass";
import { fastTrackStatus, envelope } from "../ledger/delivery/fast-track";
import { checkNativeRunbookInputs, getRunbook } from "../ledger/delivery/runbook";
import { preparedScope, validatedScope } from "../ledger/delivery/fast-track-scope";
import { requireRunbookDelivery } from "../ledger/delivery/runbook-create";
import { checkNativeOrdinaryRunbook } from "../ledger/delivery/runbook-ordinary";
import { validateBaselineWaiverApproval } from "../ledger/review/baseline-waivers";
import { validateRiskWaiverApproval } from "../ledger/review/risk-waivers";
import { listWaivers, waiverIdPattern } from "../ledger/review-facts/baseline-waivers-read";
import { listRiskWaivers, riskWaiverIdPattern } from "../ledger/review-facts/risk-waivers-read";
import { assumptionsGateEnabled, readSpecAssumptions } from "../ledger/spec/spec-assumptions";
import { latestSpecConfirmation } from "../ledger/spec/spec-confirmation";
import { readInitialSsot } from "../ledger/spec/spec-documents";
import { Ledger } from "../ledger/store";
import {
  checkReleaseSnapshot,
  checkedActions,
  detail,
  observe,
} from "../ledger/release-checks/release-inspection";
import { PrUnavailable } from "../ledger/delivery-plan/pr";
import { withinProcessDeadline } from "../git/git";
import { sha256Hex } from "../shared/hash";
import { redactArguments, redactAuditText, redactAuditOutputLabels, sensitiveKey } from "../shared/redact";

export type PendingAction = "approve" | "revoke";

export interface PendingItem {
  kind: PendingKind;
  id: string;
  task_ids: string[];
  status: string;
  actions: PendingAction[];
  target: unknown;
  summary: unknown;
  scope: unknown;
  versions: unknown;
  risk: unknown;
  impact: unknown;
  timing: unknown;
  fingerprint: string;
}

export interface PendingResult {
  workbench_root: string;
  pending: PendingItem[];
  revocable: PendingItem[];
  unverified?: PendingSelection[];
}

export interface PendingSelection {
  kind: PendingKind;
  id: string;
  action: PendingAction;
}

function matches(selection: PendingSelection | undefined, kind: PendingKind, id: string): boolean {
  return !selection || (selection.kind === kind && selection.id === id);
}

/** Give each candidate an independent verification budget and fail closed on interrupted reads. */
function qualify(
  result: PendingResult,
  kind: PendingKind,
  id: string,
  check: (deadline: number) => void,
  reportUnverified = true,
): boolean {
  let unverified = false;
  let eligible = false;
  const deadline = Date.now() + 5000;
  try {
    withinProcessDeadline(
      deadline,
      () => check(deadline),
      () => {
        unverified = true;
      },
    );
    eligible = true;
  } catch (error) {
    if (error instanceof PrUnavailable || Date.now() >= deadline) unverified = true;
  }
  if (unverified && reportUnverified) (result.unverified ??= []).push({ kind, id, action: "approve" });
  return eligible && !unverified;
}

type Display = Pick<PendingItem, "target" | "summary" | "scope" | "versions" | "risk" | "impact" | "timing">;

const emptyDisplay: Display = {
  target: null,
  summary: null,
  scope: null,
  versions: null,
  risk: null,
  impact: null,
  timing: null,
};

function safeDisplay(value: unknown): unknown {
  if (typeof value === "string")
    return redactAuditOutputLabels(redactAuditText(value)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  if (Array.isArray(value)) {
    const entries = value.every((entry) => typeof entry === "string") ? redactArguments(value) : value;
    return entries.map(safeDisplay);
  }
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        safeDisplay(key),
        sensitiveKey(key) ? "***" : safeDisplay(entry),
      ]),
    );
  return value;
}

function jsonFacts(text: string): unknown {
  return JSON.parse(text);
}

/** Display only sanitized fields. The digest is computed on the unchanged domain facts. */
function add(
  result: PendingResult,
  action: PendingAction,
  kind: PendingKind,
  id: string,
  taskIds: readonly string[],
  status: string,
  facts: unknown,
  display: Partial<Display>,
) {
  const item: PendingItem = {
    kind,
    id,
    task_ids: [...taskIds],
    status,
    actions: [action],
    ...(safeDisplay({ ...emptyDisplay, ...display }) as Display),
    fingerprint: approvalFingerprint(kind, facts),
  };
  (action === "approve" ? result.pending : result.revocable).push(item);
}

function specs(ledger: Ledger, result: PendingResult, selection?: PendingSelection) {
  if (!hasApprovalTable(ledger.db, "tasks") || !hasApprovalTable(ledger.db, "events")) return;
  for (const task of ledger.listOpenTasks()) {
    if (
      !matches(selection, "spec", task.task_id) ||
      task.status !== "OPEN" ||
      task.verification_depth === "targeted" ||
      !/^[a-z0-9._-]{3,80}$/i.test(task.task_id)
    )
      continue;
    const id = task.task_id;
    if (ledger.getSpecState(id).freeze_seq !== null) continue;
    let doc: ReturnType<typeof readInitialSsot>;
    try {
      doc = readInitialSsot(ledger, id);
      if (assumptionsGateEnabled(ledger, id)) readSpecAssumptions(doc.bytes, doc.docPath);
    } catch {
      continue;
    }
    const hash = sha256Hex(doc.bytes);
    const confirmation = latestSpecConfirmation(ledger, id)?.payload;
    if (
      confirmation?.doc_sha256 === hash &&
      confirmation.doc_path === doc.docPath &&
      confirmation.spec_dir === doc.relDir
    )
      continue;
    add(
      result,
      "approve",
      "spec",
      id,
      [id],
      "PENDING",
      specApprovalFacts(task, doc.docPath, doc.relDir, hash),
      {
        target: task.title,
        summary: doc.bytes.toString("utf8"),
        scope: doc.docPath,
        versions: { doc_sha256: hash },
        impact: "Confirm SSOT for independent technical and test specification derivation.",
      },
    );
  }
}

function runbooks(ledger: Ledger, result: PendingResult, session?: string, selection?: PendingSelection) {
  if (!hasApprovalTable(ledger.db, "runbooks")) return;
  const ids = ledger.db
    .query<{ runbook_id: string }, []>(
      "SELECT runbook_id FROM runbooks WHERE status IN ('PENDING','APPROVED') ORDER BY created_at DESC, runbook_id",
    )
    .all();
  for (const { runbook_id: id } of ids) {
    if (!matches(selection, "runbook", id)) continue;
    const record = getRunbook(ledger, id);
    if (
      !record ||
      !/^rb-[a-z0-9-]{1,32}$/i.test(id) ||
      sha256String(record.actions_json) !== record.actions_hash
    )
      continue;
    const facts = runbookApprovalFacts(ledger, record);
    let actions: RunbookActions;
    try {
      actions = JSON.parse(record.actions_json) as RunbookActions;
    } catch {
      continue;
    }
    const taskIds = facts.tasks.map(({ task_id }) => task_id);
    const display = {
      target: record.title,
      summary: actions,
      scope: {
        task_ids: taskIds,
        release_items: facts.releaseItems,
        exact: facts.exact,
        approved_session_id: record.approved_session_id,
      },
      versions: { actions_hash: record.actions_hash, tasks: facts.tasks },
      impact: "Authorize or revoke the registered runbook actions.",
      timing: { created_at: record.created_at, ttl_minutes: 30, expires_at: record.expires_at },
    };
    if (record.status === "PENDING" && selection?.action !== "revoke") {
      const qualified = qualify(result, "runbook", id, (deadline) => {
        if (facts.releases.some((release) => (release as { status: string }).status !== "VERIFIED"))
          throw new Error("Release is not VERIFIED");
        checkNativeRunbookInputs(ledger, record, actions);
        requireRunbookDelivery(ledger, taskIds, actions, session);
        for (const { release_id } of facts.releases as { release_id: string }[]) {
          const snapshot = detail(ledger, release_id);
          const checked = checkReleaseSnapshot(
            ledger,
            release_id,
            observe(ledger, snapshot, deadline),
            deadline,
          );
          if (checked.retry.length) throw new PrUnavailable("Release verification unavailable");
          if (
            checked.errors.length ||
            checked.updates.some(
              ({ item, status, live }) => item.status !== status || item.verified_head_sha !== live,
            )
          )
            throw new Error("Release evidence changed");
          checkedActions(snapshot, record);
        }
        if (!facts.releases.length) checkNativeOrdinaryRunbook(ledger, record, actions);
      });
      if (qualified) add(result, "approve", "runbook", id, taskIds, record.status, facts, display);
    }
    const active = facts.envelope as { status?: string; approved_session_id?: string } | null;
    if (active?.status !== "ACTIVE" || session === undefined || active.approved_session_id === session)
      add(result, "revoke", "runbook", id, taskIds, record.status, facts, display);
  }
}

function fastTracks(ledger: Ledger, result: PendingResult, session?: string, selection?: PendingSelection) {
  if (!hasApprovalTable(ledger.db, "fast_track_envelopes")) return;
  for (const status of fastTrackStatus(ledger, selection?.id)) {
    if (!matches(selection, "fast_track", status.envelope_id)) continue;
    if (!["PENDING", "ACTIVE"].includes(status.status) || !/^ft-\d+-[a-f0-9]+$/.test(status.envelope_id))
      continue;
    const record = envelope(ledger, status.envelope_id);
    const facts = fastTrackApprovalFacts(ledger, record);
    const linked = facts.runbook as {
      runbook_id: string;
      task_id: string | null;
      actions_json: string;
      status: string;
      expires_at: string | null;
      approved_session_id: string | null;
    } | null;
    const scope: {
      definition: ReturnType<typeof validatedScope>["definition"] | null;
      endpoint: string | null;
    } = { definition: null, endpoint: null };
    const qualified = qualify(
      result,
      "fast_track",
      record.envelope_id,
      () => {
        scope.endpoint = preparedScope(ledger, record).anchor.endpoint;
        scope.definition = validatedScope(ledger, record, session).definition;
        if (linked && record.status === "PENDING" && selection?.action !== "revoke")
          checkNativeRunbookInputs(ledger, linked, JSON.parse(linked.actions_json));
      },
      record.status === "PENDING" && selection?.action !== "revoke",
    );
    const display = {
      target: scope.endpoint,
      summary: {
        preparation:
          facts.preparation && jsonFacts((facts.preparation as { payload_json: string }).payload_json),
        runbook: linked && jsonFacts(linked.actions_json),
        stages: scope.definition?.stages ?? null,
        commands: scope.definition && "commands" in scope.definition ? scope.definition.commands : null,
      },
      scope: {
        policy_tier: record.target_endpoint,
        repos: jsonFacts(record.allowed_repos_json),
        paths: jsonFacts(record.allowed_path_globs_json),
        approved_session_id: record.approved_session_id,
      },
      versions: {
        freeze_seq: record.freeze_seq,
        spec_hashes: jsonFacts(record.spec_hashes_json),
        base_shas: jsonFacts(record.base_shas_json),
        policy_hash: record.policy_hash,
        scope_hash: record.scope_hash,
        tasks: facts.tasks,
      },
      impact: {
        delivery: "Authorize or revoke delivery within the prepared scope.",
        linked_runbook: linked?.status === "PENDING" ? "Approval also approves the linked runbook." : null,
      },
      timing: {
        ttl_minutes: record.ttl_minutes,
        expires_at: record.expires_at,
        linked_runbook_expires_at: linked?.expires_at ?? null,
        expiry_rule: linked?.expires_at
          ? "Earlier of approval time plus TTL and linked runbook expiry."
          : null,
      },
    };
    const args = ["fast_track", record.envelope_id, [record.task_id], record.status, facts, display] as const;
    const usable =
      !linked ||
      linked.status === "PENDING" ||
      (linked.status === "APPROVED" &&
        Date.parse(linked.expires_at ?? "") > Date.now() &&
        (session === undefined || session === linked.approved_session_id));
    if (record.status === "PENDING" && usable && qualified) add(result, "approve", ...args);
    if (record.status === "PENDING" || session === undefined || session === record.approved_session_id)
      add(result, "revoke", ...args);
  }
}

function waivers(ledger: Ledger, result: PendingResult, selection?: PendingSelection) {
  if (!hasApprovalTable(ledger.db, "events")) return;
  for (const waiver of selection?.kind === "baseline_waiver"
    ? []
    : listRiskWaivers(ledger, { id: selection?.id })) {
    if (
      !matches(selection, "review_waiver", waiver.waiver_id) ||
      waiver.status !== "PENDING" ||
      !riskWaiverIdPattern.test(waiver.waiver_id)
    )
      continue;
    if (!qualify(result, "review_waiver", waiver.waiver_id, () => validateRiskWaiverApproval(ledger, waiver)))
      continue;
    add(result, "approve", "review_waiver", waiver.waiver_id, [waiver.task_id], waiver.status, waiver, {
      target: { repo: waiver.repo, branch: waiver.branch, role: waiver.role, review_seq: waiver.review_seq },
      summary: { reason: waiver.reason, revisit: waiver.revisit, disposition: waiver.disposition },
      scope: waiver.disposition,
      versions: { head: waiver.head, freeze_seq: waiver.freeze_seq, report_sha256: waiver.report_sha256 },
      risk: waiver.risk,
      impact: waiver.impact,
    });
  }
  for (const waiver of selection?.kind === "review_waiver"
    ? []
    : listWaivers(ledger, { id: selection?.id })) {
    if (
      !matches(selection, "baseline_waiver", waiver.waiver_id) ||
      waiver.status !== "PENDING" ||
      !waiverIdPattern.test(waiver.waiver_id)
    )
      continue;
    if (
      !qualify(result, "baseline_waiver", waiver.waiver_id, () =>
        validateBaselineWaiverApproval(ledger, waiver),
      )
    )
      continue;
    add(result, "approve", "baseline_waiver", waiver.waiver_id, [waiver.task_id], waiver.status, waiver, {
      target: { repo: waiver.repo, branch: waiver.branch },
      summary: waiver.reason,
      scope: { evidence_kind: waiver.evidence_kind ?? null, stage_id: waiver.stage_id ?? null },
      versions: {
        head: waiver.head,
        freeze_seq: waiver.freeze_seq,
        failure_seq: "failure_seq" in waiver ? (waiver.failure_seq ?? null) : null,
        policy_sha256: "policy_sha256" in waiver ? (waiver.policy_sha256 ?? null) : null,
        baseline_log_sha256: "baseline_log_sha256" in waiver ? (waiver.baseline_log_sha256 ?? null) : null,
        failure_fingerprint: "failure_fingerprint" in waiver ? (waiver.failure_fingerprint ?? null) : null,
        environment: "environment" in waiver ? (waiver.environment ?? null) : null,
      },
      impact: "Waive only the registered verification evidence or failure.",
    });
  }
}

/** Read a consistent projection of all or one selected item without creating or migrating the ledger. */
export function readPending(root: string, session?: string, selection?: PendingSelection): PendingResult {
  const result: PendingResult = { workbench_root: root, pending: [], revocable: [] };
  if (!existsSync(ledgerDbPath(root))) return result;
  const ledger = new Ledger(root, { readonly: true, busyTimeoutMs: 500 });
  try {
    return ledger.db.transaction(() => {
      const emergency = readBreakGlassFromDb(ledger.db);
      if (emergency?.status === "ACTIVE") return result;
      if (!selection || selection.kind === "spec") specs(ledger, result, selection);
      if (!selection || selection.kind === "runbook") runbooks(ledger, result, session, selection);
      if (!selection || selection.kind === "fast_track") fastTracks(ledger, result, session, selection);
      if (!selection || ["review_waiver", "baseline_waiver"].includes(selection.kind))
        waivers(ledger, result, selection);
      if (
        emergency?.status === "PREPARED" &&
        matches(selection, "break_glass", emergency.break_glass_id) &&
        /^bg-\d{4}-[a-f0-9]{4}$/.test(emergency.break_glass_id)
      ) {
        const display = {
          target: "Current workbench",
          summary: emergency.reason,
          scope: "Emergency mode",
          impact: "Activate the emergency authorization and global development lock.",
          timing: { prepared_at: emergency.prepared_at, ttl_minutes: emergency.ttl_minutes },
        };
        for (const action of ["approve", "revoke"] as const)
          add(
            result,
            action,
            "break_glass",
            emergency.break_glass_id,
            [],
            emergency.status,
            emergency,
            display,
          );
      }
      if (selection?.action === "approve") result.revocable = [];
      if (selection?.action === "revoke") {
        result.pending = [];
        delete result.unverified;
      }
      return result;
    })();
  } finally {
    ledger.closeDb();
  }
}
