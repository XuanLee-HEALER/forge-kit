import { historicalReviewBindings } from "../spec/spec-state";
import { canonicalRepoPath } from "../../workbench/config";
import { redactSecrets } from "../../shared/redact";
import type { EventRecord, TaskReadAccess, TaskRepoRecord, TaskSpecState } from "../base/types";
import { getSpecState } from "../spec/spec-state";
import { readBoundReviewReceipt, type ReviewReceipt } from "./review-receipt";

export const riskWaiverIdPattern = /^rw-\d{4}-[a-f0-9]{4}$/;

const eventTypes = "'RISK_WAIVER_CREATED','RISK_WAIVER_APPROVED','RISK_WAIVER_REVOKED'";

export type ReviewDisposition = "risk_waiver" | "wont_fix";
export type ReviewRisk = "L1" | "L2" | "L3";

export type RiskBinding = {
  task_id: string;
  repo: string;
  branch: string;
  head: string;
  freeze_seq: number;
  review_seq: number;
  role: string;
  report_sha256: string;
  disposition: ReviewDisposition;
  risk: ReviewRisk;
  impact: string;
};
type RiskWaiver = RiskBinding & {
  waiver_id: string;
  reason: string;
  revisit: string;
  created_seq: number;
  approval_seq?: number;
  revoked_seq?: number;
  status: "PENDING" | "APPROVED" | "REVOKED";
};

export type AppliedReviewWaiver = Pick<RiskWaiver, "waiver_id" | "review_seq" | "role"> & {
  status: "APPROVED";
  // Historical close snapshots only have the original four fields.
  disposition?: ReviewDisposition;
  risk?: ReviewRisk;
  reason?: string;
  revisit?: string;
  approval_seq?: number;
  effective?: true;
};

export type BoundReviewWaiver = AppliedReviewWaiver & { repo: string; branch: string };

export function isReviewDisposition(value: unknown): value is ReviewDisposition {
  return value === "risk_waiver" || value === "wont_fix";
}

/** Accept only native blocked reports with a known original risk grade. */
export function isDisposableReview(
  review: ReviewReceipt | undefined,
  disposition: ReviewDisposition,
): review is ReviewReceipt & { risk: ReviewRisk } {
  return (
    review?.native === true &&
    review.status === "blocked" &&
    !!review.summary.trim() &&
    (review.risk === "L3" || (disposition === "wont_fix" && (review.risk === "L1" || review.risk === "L2")))
  );
}

/** Load the exact registered report, with the original event's repository binding. */
export function reviewEvent(ledger: Pick<TaskReadAccess, "db">, task: string, seq: number) {
  return ledger.db
    .query<EventRecord, [string, number]>(
      "SELECT * FROM events WHERE task_id=? AND seq=? AND json_valid(payload_json)",
    )
    .get(task, seq);
}

function frozenAt(ledger: Pick<TaskReadAccess, "db">, task: string, seq: number) {
  const event = ledger.db
    .query<{ seq: number; event_type: string }, [string, number]>(
      "SELECT seq,event_type FROM events WHERE task_id=? AND seq<? AND event_type IN ('SPEC_FROZEN','SPEC_AMENDED') ORDER BY seq DESC LIMIT 1",
    )
    .get(task, seq);
  return event?.event_type === "SPEC_FROZEN" ? event.seq : undefined;
}

/** Replay append-only dispositions, retaining only authentic human approvals and legacy binding facts. */
export function listRiskWaivers(
  ledger: Pick<TaskReadAccess, "db">,
  filter: { task?: string; id?: string; before?: number } = {},
) {
  const rows = ledger.db
    .query<EventRecord, (string | number)[]>(
      `SELECT * FROM events WHERE event_type IN (${eventTypes}) AND json_valid(payload_json)
       ${filter.task !== undefined ? "AND task_id=?" : ""}
       ${filter.id !== undefined ? "AND json_extract(payload_json,'$.waiver_id')=?" : ""}
       ${filter.before !== undefined ? "AND seq<?" : ""}
       ORDER BY id ASC`,
    )
    .iterate(
      ...[filter.task, filter.id, filter.before].filter(
        (value): value is string | number => value !== undefined,
      ),
    );
  const waivers = new Map<string, RiskWaiver>();
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as RiskWaiver;
    if (!payload || !riskWaiverIdPattern.test(payload.waiver_id)) continue;
    const existing = waivers.get(payload.waiver_id);
    if (row.event_type === "RISK_WAIVER_CREATED" && !existing) {
      const legacy = payload.disposition === undefined;
      const disposition = legacy ? "risk_waiver" : payload.disposition;
      if (!isReviewDisposition(disposition)) continue;
      if (
        !Number.isSafeInteger(payload.review_seq) ||
        payload.review_seq < 1 ||
        payload.task_id !== row.task_id ||
        typeof payload.repo !== "string" ||
        row.repo !== payload.repo ||
        row.branch !== payload.branch ||
        row.sha !== payload.head ||
        typeof payload.branch !== "string" ||
        typeof payload.reason !== "string" ||
        !payload.reason.trim() ||
        typeof payload.revisit !== "string" ||
        !payload.revisit.trim()
      )
        continue;
      const event = reviewEvent(ledger, row.task_id, payload.review_seq);
      if (!event || event.seq >= row.seq) continue;
      const report = JSON.parse(event.payload_json);
      const risk = legacy ? report?.meta?.risk : payload.risk;
      if (
        (disposition === "risk_waiver" ? risk !== "L3" : !["L1", "L2", "L3"].includes(risk)) ||
        (legacy && frozenAt(ledger, row.task_id, row.seq) !== payload.freeze_seq)
      )
        continue;
      waivers.set(payload.waiver_id, {
        ...payload,
        task_id: row.task_id,
        status: "PENDING",
        disposition,
        risk,
        impact: redactSecrets(typeof report?.summary === "string" ? report.summary : ""),
        reason: redactSecrets(payload.reason ?? ""),
        revisit: redactSecrets(payload.revisit ?? ""),
        created_seq: row.seq,
        approval_seq: undefined,
        revoked_seq: undefined,
      });
    } else if (existing && existing.task_id === row.task_id && existing.created_seq === payload.created_seq) {
      if (
        row.event_type === "RISK_WAIVER_APPROVED" &&
        existing.status === "PENDING" &&
        row.actor === "human" &&
        row.session_id?.trim() &&
        !/[\x00-\x1f\x7f]/.test(row.session_id) &&
        row.repo === existing.repo &&
        row.branch === existing.branch &&
        row.sha === existing.head &&
        frozenAt(ledger, row.task_id, row.seq) !== undefined &&
        (payload.disposition === existing.disposition ||
          (payload.disposition === undefined &&
            existing.disposition === "risk_waiver" &&
            frozenAt(ledger, row.task_id, row.seq) === existing.freeze_seq))
      ) {
        existing.status = "APPROVED";
        existing.approval_seq = row.seq;
      } else if (row.event_type === "RISK_WAIVER_REVOKED" && existing.status !== "REVOKED") {
        existing.status = "REVOKED";
        existing.revoked_seq = row.seq;
      }
    }
  }
  return [...waivers.values()];
}

/** Resolve a report issued while attached to the same task, repository and branch that is now attached. */
export function boundRiskReview(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  spec: TaskSpecState,
  seq: number,
  bindings = historicalReviewBindings(ledger, attachment.task_id),
) {
  const { task_id, repo, branch } = attachment;
  const event = reviewEvent(ledger, task_id, seq);
  if (!event?.repo || canonicalRepoPath(ledger.workbenchRoot, event.repo) !== repo || event.branch !== branch)
    return;
  const mount = ledger.db
    .query<{ seq: number; event_type: string }, [string, string, string, number]>(
      `SELECT seq,event_type FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=?
       AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') AND seq<? ORDER BY seq DESC LIMIT 1`,
    )
    .get(task_id, repo, branch, seq);
  if (!mount || mount.event_type !== "REPO_ATTACHED") return;
  const currentMount = ledger.db
    .query<{ event_type: string }, [string, string, string]>(
      `SELECT event_type FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=?
      AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') ORDER BY seq DESC LIMIT 1`,
    )
    .get(task_id, repo, branch);
  if (currentMount?.event_type !== "REPO_ATTACHED") return;
  const review = readBoundReviewReceipt(event, spec, ledger, bindings);
  if (review) return { review, freeze_seq: JSON.parse(event.payload_json).meta.freeze_seq as number };
}

/** Confirm that an approved waiver names this exact native report. */
export function matchesRiskReview(
  waiver: RiskBinding,
  binding: { review: ReviewReceipt; freeze_seq: number } | undefined,
) {
  return (
    binding !== undefined &&
    isDisposableReview(binding.review, waiver.disposition) &&
    binding.freeze_seq === waiver.freeze_seq &&
    binding.review.head === waiver.head &&
    binding.review.role === waiver.role &&
    binding.review.report_sha256 === waiver.report_sha256 &&
    binding.review.risk === waiver.risk
  );
}

/** Project effective approvals independently of coverage and other issue resolutions. */
export function readEffectiveReviewWaivers(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  spec: TaskSpecState,
): AppliedReviewWaiver[] {
  const bindings = historicalReviewBindings(ledger, attachment.task_id);
  const result: AppliedReviewWaiver[] = [];
  for (const waiver of listRiskWaivers(ledger, { task: attachment.task_id })) {
    if (
      waiver.status !== "APPROVED" ||
      waiver.approval_seq === undefined ||
      canonicalRepoPath(ledger.workbenchRoot, waiver.repo) !== attachment.repo ||
      waiver.branch !== attachment.branch
    )
      continue;
    const binding = boundRiskReview(ledger, attachment, spec, waiver.review_seq, bindings);
    if (!matchesRiskReview(waiver, binding)) continue;
    result.push({
      waiver_id: waiver.waiver_id,
      review_seq: waiver.review_seq,
      role: waiver.role,
      disposition: waiver.disposition,
      risk: waiver.risk,
      reason: waiver.reason,
      revisit: waiver.revisit,
      approval_seq: waiver.approval_seq,
      effective: true,
      status: "APPROVED",
    });
  }
  return result;
}

/** Read the effective dispositions for the currently attached branches. */
export function readTaskReviewWaivers(ledger: TaskReadAccess, task_id: string): BoundReviewWaiver[] {
  const spec = getSpecState(ledger, task_id, { metadataOnly: true });
  return ledger.getTaskRepos(task_id).flatMap((attachment) =>
    readEffectiveReviewWaivers(ledger, attachment, spec).map((waiver) => ({
      ...waiver,
      repo: attachment.repo,
      branch: attachment.branch,
    })),
  );
}

/** Discharge only the bound blocked issue; Git coverage is checked independently by the caller. */
export function applicableReviewWaivers(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  spec: TaskSpecState,
  _head: string,
  issues: ReadonlyMap<number, ReviewReceipt>,
) {
  const waivers = new Map<number, AppliedReviewWaiver>();
  if (spec.state !== "FROZEN" || !issues.size) return waivers;
  for (const waiver of readEffectiveReviewWaivers(ledger, attachment, spec)) {
    if (issues.has(waiver.review_seq) && !waivers.has(waiver.review_seq))
      waivers.set(waiver.review_seq, waiver);
  }
  return waivers;
}

/** Validate an accepted-disposition witness recorded by the delivery path. */
export function isBoundReviewWaiver(value: unknown): value is BoundReviewWaiver {
  if (!value || typeof value !== "object") return false;
  const waiver = value as Partial<BoundReviewWaiver>;
  return (
    typeof waiver.repo === "string" &&
    typeof waiver.branch === "string" &&
    typeof waiver.waiver_id === "string" &&
    riskWaiverIdPattern.test(waiver.waiver_id) &&
    typeof waiver.role === "string" &&
    Number.isSafeInteger(waiver.review_seq) &&
    Number.isSafeInteger(waiver.approval_seq) &&
    waiver.status === "APPROVED" &&
    waiver.effective === true &&
    isReviewDisposition(waiver.disposition) &&
    (waiver.risk === "L3" ||
      (waiver.disposition === "wont_fix" && (waiver.risk === "L1" || waiver.risk === "L2"))) &&
    typeof waiver.reason === "string" &&
    typeof waiver.revisit === "string"
  );
}
