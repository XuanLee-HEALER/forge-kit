import { existsSync } from "node:fs";
import type { Command } from "commander";
import {
  approvalFingerprint,
  fastTrackApprovalFacts,
  hasApprovalTable,
  type PendingKind,
  runbookApprovalFacts,
  specApprovalFacts,
} from "../ledger/base/approval-facts";
import { ledgerDbPath, sha256String } from "../ledger/base/types";
import { readBreakGlassFromDb } from "../ledger/break-glass";
import { fastTrackStatus, envelope } from "../ledger/delivery/fast-track";
import { getRunbook } from "../ledger/delivery/runbook";
import { listWaivers, waiverIdPattern } from "../ledger/review-facts/baseline-waivers-read";
import { listRiskWaivers, riskWaiverIdPattern } from "../ledger/review-facts/risk-waivers-read";
import { assumptionsGateEnabled, readSpecAssumptions } from "../ledger/spec/spec-assumptions";
import { latestSpecConfirmation } from "../ledger/spec/spec-confirmation";
import { readInitialSsot } from "../ledger/spec/spec-documents";
import { Ledger } from "../ledger/store";
import { sha256Hex } from "../shared/hash";
import { redactAuditText, redactAuditOutputLabels, sensitiveKey } from "../shared/redact";
import { findWorkbenchRoot } from "../workbench/config";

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
  if (Array.isArray(value)) return value.map(safeDisplay);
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

function specs(ledger: Ledger, result: PendingResult) {
  if (!hasApprovalTable(ledger.db, "tasks") || !hasApprovalTable(ledger.db, "events")) return;
  for (const task of ledger.listOpenTasks()) {
    if (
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

function runbooks(ledger: Ledger, result: PendingResult, session?: string) {
  if (!hasApprovalTable(ledger.db, "runbooks")) return;
  const ids = ledger.db
    .query<{ runbook_id: string }, []>(
      "SELECT runbook_id FROM runbooks WHERE status IN ('PENDING','APPROVED') ORDER BY created_at DESC, runbook_id",
    )
    .all();
  for (const { runbook_id: id } of ids) {
    const record = getRunbook(ledger, id);
    if (
      !record ||
      !/^rb-[a-z0-9-]{1,32}$/i.test(id) ||
      sha256String(record.actions_json) !== record.actions_hash
    )
      continue;
    const facts = runbookApprovalFacts(ledger, record);
    let actions: unknown;
    try {
      actions = jsonFacts(record.actions_json);
    } catch {
      continue;
    }
    const display = {
      target: record.title,
      summary: actions,
      scope: {
        task_ids: record.task_ids,
        release_items: facts.releaseItems,
        exact: facts.exact,
        approved_session_id: record.approved_session_id,
      },
      versions: { actions_hash: record.actions_hash },
      impact: "Authorize or revoke the registered runbook actions.",
      timing: { created_at: record.created_at, ttl_minutes: 30, expires_at: record.expires_at },
    };
    if (record.status === "PENDING")
      add(result, "approve", "runbook", id, record.task_ids, record.status, facts, display);
    const active = facts.envelope as { status?: string; approved_session_id?: string } | null;
    if (active?.status !== "ACTIVE" || session === undefined || active.approved_session_id === session)
      add(result, "revoke", "runbook", id, record.task_ids, record.status, facts, display);
  }
}

function fastTracks(ledger: Ledger, result: PendingResult, session?: string) {
  if (!hasApprovalTable(ledger.db, "fast_track_envelopes")) return;
  for (const status of fastTrackStatus(ledger)) {
    if (!["PENDING", "ACTIVE"].includes(status.status) || !/^ft-\d+-[a-f0-9]+$/.test(status.envelope_id))
      continue;
    const record = envelope(ledger, status.envelope_id);
    const facts = fastTrackApprovalFacts(ledger, record);
    const display = {
      target: record.target_endpoint,
      summary: {
        preparation:
          facts.preparation && jsonFacts((facts.preparation as { payload_json: string }).payload_json),
        runbook: facts.runbook && jsonFacts((facts.runbook as { actions_json: string }).actions_json),
      },
      scope: {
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
      },
      impact: "Authorize or revoke delivery within the prepared scope.",
      timing: { ttl_minutes: record.ttl_minutes, expires_at: record.expires_at },
    };
    const args = ["fast_track", record.envelope_id, [record.task_id], record.status, facts, display] as const;
    const linked = facts.runbook as {
      status: string;
      expires_at: string | null;
      approved_session_id: string | null;
    } | null;
    const usable =
      !linked ||
      linked.status === "PENDING" ||
      (linked.status === "APPROVED" &&
        Date.parse(linked.expires_at ?? "") > Date.now() &&
        (session === undefined || session === linked.approved_session_id));
    if (record.status === "PENDING" && usable) add(result, "approve", ...args);
    if (record.status === "PENDING" || session === undefined || session === record.approved_session_id)
      add(result, "revoke", ...args);
  }
}

function waivers(ledger: Ledger, result: PendingResult) {
  if (!hasApprovalTable(ledger.db, "events")) return;
  for (const waiver of listRiskWaivers(ledger)) {
    if (waiver.status !== "PENDING" || !riskWaiverIdPattern.test(waiver.waiver_id)) continue;
    add(result, "approve", "review_waiver", waiver.waiver_id, [waiver.task_id], waiver.status, waiver, {
      target: { repo: waiver.repo, branch: waiver.branch, role: waiver.role, review_seq: waiver.review_seq },
      summary: { reason: waiver.reason, revisit: waiver.revisit, disposition: waiver.disposition },
      scope: waiver.disposition,
      versions: { head: waiver.head, freeze_seq: waiver.freeze_seq, report_sha256: waiver.report_sha256 },
      risk: waiver.risk,
      impact: waiver.impact,
    });
  }
  for (const waiver of listWaivers(ledger)) {
    if (waiver.status !== "PENDING" || !waiverIdPattern.test(waiver.waiver_id)) continue;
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

/** Read a consistent, all-items projection without creating or migrating the ledger. */
export function readPending(root: string, session?: string): PendingResult {
  const result: PendingResult = { workbench_root: root, pending: [], revocable: [] };
  if (!existsSync(ledgerDbPath(root))) return result;
  const ledger = new Ledger(root, { readonly: true, busyTimeoutMs: 500 });
  try {
    return ledger.db.transaction(() => {
      const emergency = readBreakGlassFromDb(ledger.db);
      if (emergency?.status === "ACTIVE") return result;
      specs(ledger, result);
      runbooks(ledger, result, session);
      fastTracks(ledger, result, session);
      waivers(ledger, result);
      if (emergency?.status === "PREPARED" && /^bg-\d{4}-[a-f0-9]{4}$/.test(emergency.break_glass_id)) {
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
      return result;
    })();
  } finally {
    ledger.closeDb();
  }
}

/** Register the read-only pending projection on the existing Commander tree. */
export function registerPending(rex: Command) {
  rex
    .command("pending")
    .description("List pending approvals and revocable authorizations")
    .option("--json", "Output JSON")
    .option("--session <session-id>", "Filter session-specific revocation eligibility")
    .action((options: { json?: boolean; session?: string }) => {
      const result = readPending(findWorkbenchRoot(), options.session);
      if (options.json) console.log(JSON.stringify(result));
      else if (!result.pending.length && !result.revocable.length)
        console.log("No pending approvals or revocable authorizations.");
      else
        for (const [label, items] of [
          ["Pending", result.pending],
          ["Revocable", result.revocable],
        ] as const) {
          console.log(label);
          for (const item of items) console.log(JSON.stringify(item));
        }
    });
}
