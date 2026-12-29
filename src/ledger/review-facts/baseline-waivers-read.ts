import {
  failureSubset,
  type FailureFingerprint,
} from "../../verification-contracts/verification-fingerprint";
import type {
  FullVerificationMeta,
  VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import type { LedgerReader } from "../base/types";

export const waiverIdPattern = /^bw-\d{4}-[a-f0-9]{4}$/;
const eventTypes = "'BASELINE_WAIVER_CREATED','BASELINE_WAIVER_APPROVED','BASELINE_WAIVER_REVOKED'";

export type Binding = {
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
export type WaiverTarget = StageWaiverTarget | EvidenceWaiverTarget;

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

/** Replay baseline waiver events in ledger order, optionally filtered to a task or ID. */
export function listWaivers(
  ledger: Pick<LedgerReader, "db">,
  filter: { task?: string; id?: string; before?: number } = {},
) {
  const rows = ledger.db
    .query<
      {
        seq: number;
        task_id: string;
        event_type: string;
        payload_json: string;
      },
      (string | number)[]
    >(
      `SELECT seq, task_id, event_type, payload_json FROM events WHERE event_type IN (${eventTypes})
     ${filter.task !== undefined ? "AND task_id=?" : ""} ${filter.id !== undefined ? "AND json_extract(payload_json,'$.waiver_id')=?" : ""}
     ${filter.before !== undefined ? "AND seq<?" : ""}
     ORDER BY id ASC`,
    )
    .iterate(
      ...[filter.task, filter.id, filter.before].filter(
        (value): value is string | number => value !== undefined,
      ),
    );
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

/** Check an exact task, attachment, revision and freeze binding. */
export function matchesWaiverBinding(waiver: Waiver, binding: Binding) {
  return (
    waiver.task_id === binding.task_id &&
    waiver.repo === binding.repo &&
    waiver.branch === binding.branch &&
    waiver.head === binding.head &&
    waiver.freeze_seq === binding.freeze_seq
  );
}

/** Read qualifying tool evidence newest first after the applicable evidence and freeze floors. */
export function waiverEvidence(
  ledger: Pick<LedgerReader, "db">,
  binding: Binding,
  kind: "verify" | "test",
  floor: number,
  before = Infinity,
) {
  return ledger.db
    .query<{ seq: number; payload_json: string }, [string, string, string, string, number, number, string]>(
      `SELECT seq, payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=? AND branch=? AND sha=?
     AND seq>=? AND seq<? AND event_type='EVIDENCE_CAPTURED' AND actor='tool' AND json_extract(payload_json,'$.source')='tool'
     AND json_extract(payload_json,'$.kind')=? ORDER BY seq DESC`,
    )
    .iterate(
      binding.task_id,
      binding.repo,
      binding.branch,
      binding.head,
      Math.max((binding.freeze_seq ?? 0) + 1, floor),
      before,
      kind,
    );
}

function* targetedResults(
  ledger: Pick<LedgerReader, "db">,
  binding: Binding,
  floor: number,
  before = Infinity,
) {
  if (binding.freeze_seq === null) return;
  for (const row of waiverEvidence(ledger, binding, "test", floor, before)) {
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

/** Return the latest eligible targeted test sequence only when it passed. */
export function targetedTestReceipt(
  ledger: Pick<LedgerReader, "db">,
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
  if (!("failure_fingerprint" in waiver)) return matchesWaiverBinding(waiver, binding);
  const boundary = result.output_boundary;
  return (
    boundary?.version === 1 &&
    boundary.sha256 === result.output_sha256 &&
    /^[0-9a-f]{64}$/.test(boundary.sha256) &&
    failureSubset(result.failure_fingerprint, waiver.failure_fingerprint)
  );
}

/** Select the latest approved waiver matching a failed verification stage. */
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

/** Confirm the receipt references an approved matching waiver that predates the receipt. */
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

/** Validate any recorded targeted witness at execution time and retain each waiver's current test rule. */
export function waivedStageTargetedReceipt(
  ledger: Pick<LedgerReader, "db">,
  waiver: Waiver,
  binding: Binding,
  result: VerificationStageResult,
  receiptSeq: number,
  floor: number,
  currentTargeted: number | undefined,
  before = Infinity,
) {
  if (currentTargeted === undefined) return;
  const fingerprint = "failure_fingerprint" in waiver;
  if (result.targeted_seq === undefined) return fingerprint ? undefined : currentTargeted;
  const seq = priorTargetedTestReceipt(ledger, binding, receiptSeq, floor, fingerprint ? before : receiptSeq);
  if (seq === result.targeted_seq) return seq;
}

/** Find the targeted pass at execution time, unless a failure has since invalidated it. */
export function priorTargetedTestReceipt(
  ledger: Pick<LedgerReader, "db">,
  binding: Binding,
  receiptSeq: number,
  floor: number,
  before = Infinity,
) {
  for (const targeted of targetedResults(ledger, binding, floor, before)) {
    // A later failed test invalidates this full receipt even after another
    // targeted pass. The selected stage needs a new full execution.
    if (!targeted.passed) return;
    if (targeted.seq < receiptSeq) return targeted.seq;
  }
}

/** Select the most recently approved waiver for the specified evidence kind and binding. */
export function waiverForEvidence(waivers: Waiver[], binding: Binding, kind: string) {
  let latest: Waiver | undefined;
  for (const waiver of waivers) {
    if (
      waiver.evidence_kind === kind &&
      waiver.status === "APPROVED" &&
      matchesWaiverBinding(waiver, binding) &&
      (waiver.approval_seq ?? 0) > (latest?.approval_seq ?? 0)
    )
      latest = waiver;
  }
  return latest;
}
