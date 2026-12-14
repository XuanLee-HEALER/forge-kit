import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import { sha256File } from "../../shared/path";
import { redactSecrets } from "../../shared/redact";
import {
  failureSubset,
  validFailureFingerprint,
  type FailureFingerprint,
} from "../../verify/failure-parser/verification-fingerprint";
import { recordedFailureFingerprint } from "../../verify/receipts/verification-log-evidence";
import {
  currentVerificationMeta,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verify/receipts/verification-receipt";
import { lockedFailureParser, verificationPolicy } from "../../workbench/workflow-config";
import { cleanCheckout, executionSnapshot } from "../delivery/execution";
import { resolveTaskCheckout } from "../checkout";
import { appendEventInTx, withImmediateTx } from "../transactions";
import type { LedgerReader } from "../types";

export const waiverIdPattern = /^bw-\d{4}-[a-f0-9]{4}$/;
const eventTypes = "'BASELINE_WAIVER_CREATED','BASELINE_WAIVER_APPROVED','BASELINE_WAIVER_REVOKED'";

type Binding = {
  task_id: string;
  repo: string;
  branch: string;
  head: string;
  freeze_seq: number | null;
};

type StageWaiverTarget = {
  stage_id: string;
  evidence_kind?: never;
  policy_sha256: string;
  environment: string;
  failure_seq: number;
  baseline_log_sha256?: string;
  failure_fingerprint?: FailureFingerprint;
};
type EvidenceWaiverTarget = { evidence_kind: string; stage_id?: never };
type WaiverTarget = StageWaiverTarget | EvidenceWaiverTarget;

type WaiverRecord = Binding & {
  waiver_id: string;
  reason: string;
  created_seq: number;
  approval_seq?: number;
  revoked_seq?: number;
  status: "PENDING" | "APPROVED" | "REVOKED";
};
type Waiver = WaiverRecord & WaiverTarget;

export type WaiverReceipt = {
  repo: string;
  head: string;
  stage_id: string;
  waiver_id: string;
  verification_seq: number;
  targeted_seq: number;
};

export function listWaivers(ledger: LedgerReader, filter: { task?: string; id?: string } = {}) {
  const rows = ledger.db
    .query<
      {
        seq: number;
        task_id: string;
        event_type: string;
        payload_json: string;
      },
      string[]
    >(
      `SELECT seq, task_id, event_type, payload_json FROM events WHERE event_type IN (${eventTypes})
     ${filter.task !== undefined ? "AND task_id=?" : ""} ${filter.id !== undefined ? "AND json_extract(payload_json,'$.waiver_id')=?" : ""}
     ORDER BY id ASC`,
    )
    .iterate(...[filter.task, filter.id].filter((value): value is string => value !== undefined));
  const waivers = new Map<string, Waiver>();
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as Waiver;
    const existing = waivers.get(payload.waiver_id);
    if (row.event_type === "BASELINE_WAIVER_CREATED") {
      waivers.set(payload.waiver_id, {
        ...payload,
        task_id: row.task_id,
        status: "PENDING",
        created_seq: row.seq,
      });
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
  return (
    waiver.task_id === binding.task_id &&
    waiver.repo === binding.repo &&
    waiver.branch === binding.branch &&
    waiver.head === binding.head &&
    waiver.freeze_seq === binding.freeze_seq
  );
}

function evidence(ledger: LedgerReader, binding: Binding, kind: "verify" | "test", floor: number) {
  return ledger.db
    .query<{ seq: number; payload_json: string }, [string, string, string, string, number, string]>(
      `SELECT seq, payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=? AND branch=? AND sha=?
     AND seq>=? AND event_type='EVIDENCE_CAPTURED' AND actor='tool' AND json_extract(payload_json,'$.source')='tool'
     AND json_extract(payload_json,'$.kind')=? ORDER BY seq DESC`,
    )
    .iterate(
      binding.task_id,
      binding.repo,
      binding.branch,
      binding.head,
      Math.max((binding.freeze_seq ?? 0) + 1, floor),
      kind,
    );
}

function* targetedResults(ledger: LedgerReader, binding: Binding, floor: number) {
  if (binding.freeze_seq === null) return;
  for (const row of evidence(ledger, binding, "test", floor)) {
    const { status, meta } = JSON.parse(row.payload_json);
    if (
      meta?.mode === "targeted" &&
      meta.review_task_id === binding.task_id &&
      meta.freeze_seq === binding.freeze_seq
    )
      yield {
        seq: row.seq,
        passed:
          status === "pass" &&
          meta.exit_code === 0 &&
          meta.termination === "" &&
          !meta.startup_failure &&
          !meta.failed_phase,
      };
  }
}

export function targetedTestReceipt(
  ledger: LedgerReader,
  binding: Binding,
  floor: number,
): number | undefined {
  for (const result of targetedResults(ledger, binding, floor)) {
    return result.passed ? result.seq : undefined;
  }
}

function stageMatches(
  waiver: Waiver,
  binding: Binding,
  result: VerificationStageResult,
  meta: FullVerificationMeta,
) {
  if (
    waiver.status !== "APPROVED" ||
    waiver.task_id !== binding.task_id ||
    waiver.repo !== binding.repo ||
    waiver.branch !== binding.branch ||
    waiver.stage_id !== result.stage ||
    waiver.policy_sha256 !== meta.policy_sha256 ||
    waiver.environment !== meta.environment ||
    result.termination !== "" ||
    !Number.isInteger(result.exit_code) ||
    result.exit_code === 0
  )
    return false;
  if (!("failure_fingerprint" in waiver)) return matches(waiver, binding);
  const boundary = result.output_boundary;
  return (
    boundary?.version === 1 &&
    boundary.sha256 === result.output_sha256 &&
    /^[0-9a-f]{64}$/.test(boundary.sha256) &&
    failureSubset(result.failure_fingerprint, waiver.failure_fingerprint)
  );
}

export function waiverForStage(
  waivers: Waiver[],
  binding: Binding,
  result: VerificationStageResult,
  meta: FullVerificationMeta,
  targeted?: number,
) {
  return waivers.findLast(
    (waiver) =>
      stageMatches(waiver, binding, result, meta) &&
      (!("failure_fingerprint" in waiver) || targeted !== undefined),
  );
}

export function waiverReferenceValid(
  waivers: Waiver[],
  binding: Binding,
  result: VerificationStageResult,
  receiptSeq: number,
  meta: FullVerificationMeta,
) {
  return waivers.find(
    (waiver) =>
      stageMatches(waiver, binding, result, meta) &&
      waiver.waiver_id === result.waiver_id &&
      waiver.approval_seq === result.waiver_approval_seq &&
      waiver.approval_seq !== undefined &&
      waiver.approval_seq < receiptSeq,
  );
}

export function waivedStageTargetedReceipt(
  ledger: LedgerReader,
  waiver: Waiver,
  binding: Binding,
  result: VerificationStageResult,
  receiptSeq: number,
  floor: number,
  currentTargeted: number | undefined,
) {
  if (currentTargeted === undefined || !("failure_fingerprint" in waiver)) return currentTargeted;
  if (result.targeted_seq === undefined) return;
  for (const targeted of targetedResults(ledger, binding, floor)) {
    // A later failed test invalidates this full receipt even after another
    // targeted pass. The selected stage needs a new full execution.
    if (!targeted.passed) return;
    if (targeted.seq < receiptSeq) return targeted.seq === result.targeted_seq ? targeted.seq : undefined;
  }
}

export function waiverForEvidence(waivers: Waiver[], binding: Binding, kind: string) {
  let latest: Waiver | undefined;
  for (const waiver of waivers) {
    if (
      waiver.evidence_kind === kind &&
      waiver.status === "APPROVED" &&
      matches(waiver, binding) &&
      (waiver.approval_seq ?? 0) > (latest?.approval_seq ?? 0)
    )
      latest = waiver;
  }
  return latest;
}

function appendWaiver(
  ledger: LedgerReader,
  binding: Binding,
  target: WaiverTarget,
  reason: string,
  session?: string,
) {
  const { task_id, repo, branch, head, freeze_seq } = binding;
  const now = new Date();
  const date = String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
  for (let attempt = 0; attempt < 100; attempt++) {
    const waiver_id = "bw-" + date + "-" + randomBytes(2).toString("hex");
    if (listWaivers(ledger, { id: waiver_id }).length) continue;
    appendEventInTx(ledger.db, {
      task_id,
      event_type: "BASELINE_WAIVER_CREATED",
      actor: "agent",
      session_id: session,
      repo,
      branch,
      sha: head,
      payload: { waiver_id, repo, branch, head, freeze_seq, ...target, reason },
    });
    return listWaivers(ledger, { id: waiver_id })[0];
  }
  throw new Error("Could not allocate a unique baseline waiver ID");
}

type CreateWaiver = { task: string; repo: string; sha: string; reason: string; session?: string } & (
  | { stage: string; evidence?: never; baselineLog?: string }
  | { evidence: string; stage?: never; baselineLog?: never }
);

export function createWaiver(ledger: LedgerReader, params: CreateWaiver) {
  const reason = redactSecrets(params.reason.trim());
  if (!reason) throw new Error("A baseline waiver requires a non-empty --reason");
  const baselineLogDigest =
    params.baselineLog === undefined ? undefined : sha256File(resolve(params.baselineLog));
  if (baselineLogDigest === null) throw new Error("Baseline log must be a readable regular file");
  return withImmediateTx(ledger.db, () => {
    const snap = executionSnapshot(ledger, params);
    if (!snap.freeze_seq || snap.head !== params.sha)
      throw new Error("Baseline waiver requires the frozen task's current full HEAD");
    const config = resolveInstance(ledger.workbenchRoot);
    const selection = resolveVerificationForRepo(config, snap.repo);
    if (params.evidence !== undefined) {
      if (!selection.required_evidence.includes(params.evidence))
        throw new Error("Evidence kind is not configured for " + snap.repo + ": " + params.evidence);
      return appendWaiver(ledger, snap, { evidence_kind: params.evidence }, reason, params.session);
    }
    const stageId = params.stage;
    if (!selection.stages.includes(stageId))
      throw new Error("Stage is not configured for " + snap.repo + ": " + stageId);
    const parser = config.stages.get(stageId)!.value.failure_parser;
    const policies = new Map<string, string>();
    for (const row of evidence(ledger, snap, "verify", Math.max(snap.floors.lint, snap.floors.test))) {
      const payload = JSON.parse(row.payload_json) as { status: string; meta?: FullVerificationMeta };
      const meta = currentVerificationMeta(payload.meta, snap.task_id, snap.freeze_seq);
      const environment = meta?.environment;
      if (
        !meta ||
        meta.startup_failure ||
        (environment !== "isolated" && environment !== selection.environment)
      )
        continue;
      if (!policies.has(environment))
        policies.set(
          environment,
          verificationPolicy(ledger.workbenchRoot, snap.repo, snap.head, config, environment, snap.dir),
        );
      const policy = policies.get(environment)!;
      if (meta.policy_sha256 !== policy || !Array.isArray(meta.stages)) continue;
      const stage = meta.stages.find((stage) => stage?.stage === stageId);
      if (
        payload.status !== "fail" ||
        stage?.termination !== "" ||
        !Number.isInteger(stage?.exit_code) ||
        stage.exit_code === 0
      )
        continue;
      const parserFailure =
        "Cannot reproduce the failure fingerprint for stage " +
        stageId +
        ". Stages with a failure_parser require a matching fingerprint from verification and log replay. " +
        "Check the parser configuration and sandbox availability. See forge instance contract failure_parser";
      if (parser && !validFailureFingerprint(stage.failure_fingerprint)) throw new Error(parserFailure);

      const fingerprint = recordedFailureFingerprint(
        ledger.workbenchRoot,
        snap.task_id,
        stage,
        (checkout) => {
          if (!parser) return;
          const recordedCheckout = lstatSync(checkout, { throwIfNoEntry: false });
          const executionDir = recordedCheckout ? checkout : snap.dir;
          if (executionDir !== snap.dir) {
            if (!recordedCheckout?.isDirectory()) throw new Error("Invalid recorded verification checkout");
            cleanCheckout(executionDir);
          }
          return lockedFailureParser(
            ledger.workbenchRoot,
            snap.repo,
            snap.head,
            config,
            environment,
            stageId,
            snap.dir,
            executionDir,
            policy,
          );
        },
      );
      if (parser && !fingerprint) throw new Error(parserFailure);
      return appendWaiver(
        ledger,
        snap,
        {
          stage_id: stageId,
          policy_sha256: policy,
          environment,
          failure_seq: row.seq,
          ...(baselineLogDigest && { baseline_log_sha256: baselineLogDigest }),
          ...(fingerprint && { failure_fingerprint: fingerprint }),
        },
        reason,
        params.session,
      );
    }
    throw new Error(
      "No executed failed full verification stage matches the current task, HEAD, freeze and policy",
    );
  });
}

export function approveWaiverFromPrompt(ledger: LedgerReader, id: string, session: string) {
  if (!session || /[\x00-\x1f\x7f]/.test(session))
    throw new Error("Baseline waiver approval requires a valid session");
  return withImmediateTx(ledger.db, () => {
    const waiver = listWaivers(ledger, { id })[0];
    if (!waiver || waiver.status !== "PENDING") throw new Error("Baseline waiver is not PENDING: " + id);
    const attachment = ledger
      .getTaskRepos(waiver.task_id)
      .find((row) => row.repo === waiver.repo && row.branch === waiver.branch);
    if (!attachment) throw new Error("Baseline waiver attachment changed");
    const checkout = resolveTaskCheckout(ledger.workbenchRoot, attachment);
    const snap = executionSnapshot(ledger, { task: waiver.task_id, repo: waiver.repo, cwd: checkout.dir });
    if (!matches(waiver, snap)) throw new Error("Baseline waiver HEAD or frozen specification changed");
    const config = resolveInstance(ledger.workbenchRoot);
    const selection = resolveVerificationForRepo(config, snap.repo);
    if (waiver.evidence_kind !== undefined) {
      if (!selection.required_evidence.includes(waiver.evidence_kind))
        throw new Error(
          "Evidence kind is no longer configured for " + snap.repo + ": " + waiver.evidence_kind,
        );
    } else {
      const environment = waiver.environment;
      if (
        (environment !== "isolated" && environment !== selection.environment) ||
        !selection.stages.includes(waiver.stage_id) ||
        verificationPolicy(ledger.workbenchRoot, snap.repo, snap.head, config, environment, snap.dir) !==
          waiver.policy_sha256
      )
        throw new Error("Baseline waiver verification policy changed");
    }
    appendEventInTx(ledger.db, {
      task_id: waiver.task_id,
      event_type: "BASELINE_WAIVER_APPROVED",
      actor: "human",
      session_id: session,
      repo: waiver.repo,
      branch: waiver.branch,
      sha: waiver.head,
      payload: { waiver_id: id, created_seq: waiver.created_seq },
    });
    return listWaivers(ledger, { id })[0];
  });
}

export function revokeWaiver(ledger: LedgerReader, id: string, session?: string, reason?: string) {
  return withImmediateTx(ledger.db, () => {
    const waiver = listWaivers(ledger, { id })[0];
    if (!waiver) throw new Error("Baseline waiver not found: " + id);
    if (waiver.status !== "REVOKED")
      appendEventInTx(ledger.db, {
        task_id: waiver.task_id,
        event_type: "BASELINE_WAIVER_REVOKED",
        actor: "agent",
        session_id: session,
        repo: waiver.repo,
        branch: waiver.branch,
        sha: waiver.head,
        payload: {
          waiver_id: id,
          created_seq: waiver.created_seq,
          ...(reason === undefined ? {} : { reason: redactSecrets(reason.trim()) }),
        },
      });
    return listWaivers(ledger, { id })[0];
  });
}
