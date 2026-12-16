import { isOid, runGit } from "../../git/git";
import { resolveTaskCheckout } from "../checkout";
import type { EventRecord, LedgerReader, TaskRepoRecord, TaskSpecState } from "../types";
import type { ReviewReceipt } from "./review-receipt";

export const riskWaiverIdPattern = /^rw-\d{4}-[a-f0-9]{4}$/;

const eventTypes = "'RISK_WAIVER_CREATED','RISK_WAIVER_APPROVED','RISK_WAIVER_REVOKED'";

export type RiskBinding = {
  task_id: string;
  repo: string;
  branch: string;
  head: string;
  freeze_seq: number;
  review_seq: number;
  role: string;
  report_sha256: string;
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
};

/** Replay native risk waiver events in ledger order, retaining only valid human approvals. */
export function listRiskWaivers(
  ledger: Pick<LedgerReader, "db">,
  filter: { task?: string; id?: string } = {},
) {
  const rows = ledger.db
    .query<EventRecord, string[]>(
      `SELECT * FROM events WHERE event_type IN (${eventTypes})
       ${filter.task !== undefined ? "AND task_id=?" : ""}
       ${filter.id !== undefined ? "AND json_extract(payload_json,'$.waiver_id')=?" : ""}
       ORDER BY id ASC`,
    )
    .iterate(...[filter.task, filter.id].filter((value): value is string => value !== undefined));
  const waivers = new Map<string, RiskWaiver>();
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as RiskWaiver;
    const existing = waivers.get(payload.waiver_id);
    if (row.event_type === "RISK_WAIVER_CREATED") {
      waivers.set(payload.waiver_id, {
        ...payload,
        task_id: row.task_id,
        status: "PENDING",
        created_seq: row.seq,
      });
    } else if (existing && existing.task_id === row.task_id && existing.created_seq === payload.created_seq) {
      if (
        row.event_type === "RISK_WAIVER_APPROVED" &&
        existing.status === "PENDING" &&
        row.actor === "human" &&
        row.session_id?.trim()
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

/** Require a native L3 review in the blocked state. */
export function isBlockedL3Review(review: ReviewReceipt | undefined): review is ReviewReceipt {
  return review?.native === true && review.status === "blocked" && review.risk === "L3";
}

/** Resolve the attached local branch commit, throwing if the ref is unreadable. */
export function branchHead(ledger: Pick<LedgerReader, "workbenchRoot">, attachment: TaskRepoRecord) {
  const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
  const result = runGit(dir, [
    "--no-replace-objects",
    "rev-parse",
    "--verify",
    "--end-of-options",
    "refs/heads/" + attachment.branch + "^{commit}",
  ]);
  const head = result.stdout.trim();
  if (result.code || !isOid(head))
    throw new Error("Cannot resolve attached branch HEAD: " + attachment.repo + ":" + attachment.branch);
  return head;
}

/** Resolve one approved waiver per unresolved review, subject to the original exact-branch binding. */
export function applicableReviewWaivers(
  ledger: Pick<LedgerReader, "db" | "workbenchRoot">,
  attachment: TaskRepoRecord,
  spec: TaskSpecState,
  head: string,
  issues: ReadonlyMap<number, ReviewReceipt>,
) {
  const waivers = new Map<number, AppliedReviewWaiver>();
  if (!issues.size) return waivers;
  for (const waiver of listRiskWaivers(ledger, { task: attachment.task_id })) {
    const review = issues.get(waiver.review_seq);
    if (
      waiver.status === "APPROVED" &&
      waiver.repo === attachment.repo &&
      waiver.branch === attachment.branch &&
      waiver.freeze_seq === spec.freeze_seq &&
      waiver.head === head &&
      isBlockedL3Review(review) &&
      review.head === head &&
      waiver.role === review.role &&
      waiver.report_sha256 === review.report_sha256 &&
      !waivers.has(waiver.review_seq)
    )
      waivers.set(waiver.review_seq, {
        waiver_id: waiver.waiver_id,
        review_seq: waiver.review_seq,
        role: waiver.role,
        status: waiver.status,
      });
  }
  if (waivers.size) {
    try {
      if (branchHead(ledger, attachment) === head) return waivers;
    } catch {
      // A risk waiver cannot apply when the live branch reference is unavailable.
    }
    waivers.clear();
  }
  return waivers;
}
