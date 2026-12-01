import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { resolveInstance, resolveVerificationForRepo } from "../instance";
import { sha256File } from "../shared/path";
import { redactSecrets } from "../shared/redact";
import { currentVerificationMeta, type FullVerificationMeta, type VerificationStageResult } from "../verification-receipt";
import { verificationPolicy } from "../workflow-config";
import { executionSnapshot } from "./execution";
import { resolveTaskCheckout } from "./checkout";
import type { Ledger } from "./store";
import { appendEventInTx, withImmediateTx } from "./transactions";
import type { LedgerReader } from "./types";

export const waiverIdPattern = /^bw-\d{4}-[a-f0-9]{4}$/;
const eventTypes = "'BASELINE_WAIVER_CREATED','BASELINE_WAIVER_APPROVED','BASELINE_WAIVER_REVOKED'";

type Binding = {
  task_id: string;
  repo: string;
  branch: string;
  head: string;
  freeze_seq: number | null;
};

type Waiver = Binding & {
  waiver_id: string;
  stage_id: string;
  policy_sha256: string;
  environment: string;
  failure_seq: number;
  reason: string;
  baseline_log_sha256?: string;
  created_seq: number;
  approval_seq?: number;
  revoked_seq?: number;
  status: "PENDING" | "APPROVED" | "REVOKED";
};

export type WaiverReceipt = {
  repo: string;
  head: string;
  stage_id: string;
  waiver_id: string;
  verification_seq: number;
  targeted_seq: number;
};

export function listWaivers(ledger: LedgerReader, filter: { task?: string; id?: string } = {}) {
  const rows = ledger.db.query<{
    seq: number; task_id: string; event_type: string; payload_json: string;
  }, string[]>(
    `SELECT seq, task_id, event_type, payload_json FROM events WHERE event_type IN (${eventTypes})
     ${filter.task !== undefined ? "AND task_id=?" : ""} ${filter.id !== undefined ? "AND json_extract(payload_json,'$.waiver_id')=?" : ""}
     ORDER BY id ASC`,
  ).iterate(...[filter.task, filter.id].filter((value): value is string => value !== undefined));
  const waivers = new Map<string, Waiver>();
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as Waiver;
    const existing = waivers.get(payload.waiver_id);
    if (row.event_type === "BASELINE_WAIVER_CREATED") {
      waivers.set(payload.waiver_id, {...payload, task_id: row.task_id, status: "PENDING", created_seq: row.seq});
    } else if (existing && existing.task_id === row.task_id && existing.created_seq === payload.created_seq) {
      if (row.event_type === "BASELINE_WAIVER_APPROVED" && existing.status === "PENDING") {
        existing.status = "APPROVED";
        existing.approval_seq = row.seq;
      } else if (row.event_type === "BASELINE_WAIVER_REVOKED" && existing.status !== "REVOKED") {
        existing.status = "REVOKED";
        existing.revoked_seq = row.seq;
      }
    }
  }
  return [...waivers.values()];
}

function matches(waiver: Waiver, binding: Binding) {
  return waiver.task_id === binding.task_id && waiver.repo === binding.repo && waiver.branch === binding.branch &&
    waiver.head === binding.head && waiver.freeze_seq === binding.freeze_seq;
}

function evidence(ledger: LedgerReader, binding: Binding, kind: "verify" | "test", floor: number) {
  return ledger.db.query<{ seq: number; payload_json: string }, [string, string, string, string, number, string]>(
    `SELECT seq, payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=? AND branch=? AND sha=?
     AND seq>=? AND event_type='EVIDENCE_CAPTURED' AND actor='tool' AND json_extract(payload_json,'$.source')='tool'
     AND json_extract(payload_json,'$.kind')=? ORDER BY seq DESC`,
  ).iterate(binding.task_id, binding.repo, binding.branch, binding.head, Math.max((binding.freeze_seq ?? 0) + 1, floor), kind);
}

export function targetedTestReceipt(ledger: LedgerReader, binding: Binding, floor: number): number | undefined {
  if (binding.freeze_seq === null) return;
  for (const row of evidence(ledger, binding, "test", floor)) {
    const {status, meta} = JSON.parse(row.payload_json);
    if (meta?.mode === "targeted" && meta.review_task_id === binding.task_id && meta.freeze_seq === binding.freeze_seq)
      return status === "pass" && meta.exit_code === 0 && meta.termination === "" ? row.seq : undefined;
  }
}

export function waiverForStage(waivers: Waiver[], binding: Binding, stage: string, policy?: string, environment?: string) {
  return waivers.findLast(waiver => waiver.status === "APPROVED" && matches(waiver, binding) &&
    waiver.stage_id === stage && waiver.policy_sha256 === policy && waiver.environment === environment);
}

export function waiverReferenceValid(waivers: Waiver[], binding: Binding, result: VerificationStageResult, receiptSeq: number, meta: FullVerificationMeta) {
  return result.termination === "" && waivers.some(waiver => waiver.status === "APPROVED" && matches(waiver, binding) &&
    waiver.stage_id === result.stage && waiver.policy_sha256 === meta.policy_sha256 && waiver.environment === meta.environment &&
    waiver.waiver_id === result.waiver_id && waiver.approval_seq === result.waiver_approval_seq &&
    waiver.approval_seq !== undefined && waiver.approval_seq < receiptSeq);
}

export function createWaiver(ledger: Ledger, params: {
  task: string; repo: string; stage: string; sha: string; reason: string; baselineLog?: string; session?: string;
}) {
  const reason = redactSecrets(params.reason.trim());
  if (!reason) throw Error("A baseline waiver requires a non-empty --reason");
  const baselineLogDigest = params.baselineLog === undefined ? undefined : sha256File(resolve(params.baselineLog));
  if (baselineLogDigest === null) throw Error("Baseline log must be a readable regular file");
  return withImmediateTx(ledger.db, () => {
    const snap = executionSnapshot(ledger, params);
    if (!snap.freeze_seq || snap.head !== params.sha) throw Error("Baseline waiver requires the frozen task's current full HEAD");
    const config = resolveInstance(ledger.workbenchRoot);
    const selection = resolveVerificationForRepo(config, snap.repo);
    if (!selection.stages.includes(params.stage)) throw Error("Stage is not configured for " + snap.repo + ": " + params.stage);
    const policies = new Map<string, string>();
    for (const row of evidence(ledger, snap, "verify", Math.max(snap.floors.lint, snap.floors.test))) {
      const payload = JSON.parse(row.payload_json) as { status: string; meta?: FullVerificationMeta };
      const meta = currentVerificationMeta(payload.meta, snap.task_id, snap.freeze_seq);
      const environment = meta?.environment;
      if (!meta || meta.startup_failure || (environment !== "isolated" && environment !== selection.environment)) continue;
      if (!policies.has(environment)) policies.set(environment, verificationPolicy(ledger.workbenchRoot, snap.repo, snap.head, config, environment, snap.dir));
      if (meta.policy_sha256 !== policies.get(environment) || !Array.isArray(meta.stages)) continue;
      const stage = meta.stages.find(stage => stage?.stage === params.stage);
      if (payload.status !== "fail" || stage?.termination !== "" || !Number.isInteger(stage?.exit_code) || stage.exit_code === 0) continue;

      const now = new Date();
      const date = String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
      for (let attempt = 0; attempt < 100; attempt++) {
        const waiver_id = "bw-" + date + "-" + randomBytes(2).toString("hex");
        if (listWaivers(ledger, {id: waiver_id}).length) continue;
        appendEventInTx(ledger.db, {
          task_id: snap.task_id, event_type: "BASELINE_WAIVER_CREATED", actor: "agent", session_id: params.session,
          repo: snap.repo, branch: snap.branch, sha: snap.head,
          payload: {
            waiver_id, repo: snap.repo, branch: snap.branch, head: snap.head, freeze_seq: snap.freeze_seq,
            stage_id: params.stage, policy_sha256: meta.policy_sha256, environment, failure_seq: row.seq, reason,
            ...(baselineLogDigest && { baseline_log_sha256: baselineLogDigest }),
          },
        });
        return listWaivers(ledger, {id: waiver_id})[0];
      }
      throw Error("Could not allocate a unique baseline waiver ID");
    }
    throw Error("No executed failed full verification stage matches the current task, HEAD, freeze and policy");
  });
}

export function approveWaiverFromPrompt(ledger: Ledger, id: string, session: string) {
  if (!session || /[\x00-\x1f\x7f]/.test(session)) throw Error("Baseline waiver approval requires a valid session");
  return withImmediateTx(ledger.db, () => {
    const waiver = listWaivers(ledger, {id})[0];
    if (!waiver || waiver.status !== "PENDING") throw Error("Baseline waiver is not PENDING: " + id);
    const attachment = ledger.getTaskRepos(waiver.task_id).find(row => row.repo === waiver.repo && row.branch === waiver.branch);
    if (!attachment) throw Error("Baseline waiver attachment changed");
    const checkout = resolveTaskCheckout(ledger.workbenchRoot, attachment);
    const snap = executionSnapshot(ledger, { task: waiver.task_id, repo: waiver.repo, cwd: checkout.dir });
    if (!matches(waiver, snap)) throw Error("Baseline waiver HEAD or frozen specification changed");
    const config = resolveInstance(ledger.workbenchRoot);
    const selection = resolveVerificationForRepo(config, snap.repo);
    const environment = waiver.environment;
    if ((environment !== "isolated" && environment !== selection.environment) || !selection.stages.includes(waiver.stage_id) ||
        verificationPolicy(ledger.workbenchRoot, snap.repo, snap.head, config, environment, snap.dir) !== waiver.policy_sha256)
      throw Error("Baseline waiver verification policy changed");
    appendEventInTx(ledger.db, {
      task_id: waiver.task_id, event_type: "BASELINE_WAIVER_APPROVED", actor: "human", session_id: session,
      repo: waiver.repo, branch: waiver.branch, sha: waiver.head,
      payload: { waiver_id: id, created_seq: waiver.created_seq },
    });
    return listWaivers(ledger, {id})[0];
  });
}

export function revokeWaiver(ledger: LedgerReader, id: string, session?: string) {
  return withImmediateTx(ledger.db, () => {
    const waiver = listWaivers(ledger, {id})[0];
    if (!waiver) throw Error("Baseline waiver not found: " + id);
    if (waiver.status !== "REVOKED") appendEventInTx(ledger.db, {
      task_id: waiver.task_id, event_type: "BASELINE_WAIVER_REVOKED", actor: "agent", session_id: session,
      repo: waiver.repo, branch: waiver.branch, sha: waiver.head,
      payload: { waiver_id: id, created_seq: waiver.created_seq },
    });
    return listWaivers(ledger, {id})[0];
  });
}
