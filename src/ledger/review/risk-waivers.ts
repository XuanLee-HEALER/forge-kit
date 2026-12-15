import { randomBytes } from "node:crypto";
import { canonicalRepoPath } from "../../workbench/config";
import { isOid, runGit } from "../../git/git";
import { redactSecrets } from "../../shared/redact";
import { resolveTaskCheckout } from "../checkout";
import { readReviewReceipt, type ReviewReceipt } from "./review-receipt";
import { getSpecState } from "../spec/spec-state";
import { appendEventInTx, withImmediateTx } from "../transactions";
import type { EventRecord, LedgerReader, TaskRepoRecord, TaskSpecState } from "../types";

export const riskWaiverIdPattern = /^rw-\d{4}-[a-f0-9]{4}$/;

const eventTypes = "'RISK_WAIVER_CREATED','RISK_WAIVER_APPROVED','RISK_WAIVER_REVOKED'";

type RiskBinding = {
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

export function listRiskWaivers(ledger: LedgerReader, filter: { task?: string; id?: string } = {}) {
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

function isBlockedL3Review(review: ReviewReceipt | undefined): review is ReviewReceipt {
  return review?.native === true && review.status === "blocked" && review.risk === "L3";
}

function branchHead(ledger: LedgerReader, attachment: TaskRepoRecord) {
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

function currentReview(ledger: LedgerReader, task_id: string, repo: string, review_seq: number) {
  if (ledger.getTask(task_id)?.status !== "OPEN") throw new Error("Risk waiver requires an OPEN task");
  const spec = getSpecState(ledger, task_id, { metadataOnly: true });
  if (spec.state !== "FROZEN" || spec.freeze_seq === null)
    throw new Error("Risk waiver requires a FROZEN specification");
  const event = ledger.db
    .query<EventRecord, [string, number]>(
      "SELECT * FROM events WHERE task_id=? AND seq=? AND json_valid(payload_json)",
    )
    .get(task_id, review_seq);
  const review = event ? readReviewReceipt(event, spec) : undefined;
  if (
    !event?.repo ||
    canonicalRepoPath(ledger.workbenchRoot, event.repo) !== repo ||
    !isBlockedL3Review(review)
  )
    throw new Error("Risk waiver requires a current native blocked L3 review on the selected repository");
  const attachment = ledger
    .getTaskRepos(task_id)
    .find((row) => row.repo === repo && row.branch === event.branch);
  if (!attachment) throw new Error("Risk waiver review branch is not attached to the task");
  if (branchHead(ledger, attachment) !== review.head)
    throw new Error("Risk waiver review HEAD differs from attached branch HEAD");
  return {
    task_id,
    repo,
    branch: attachment.branch,
    head: review.head,
    freeze_seq: spec.freeze_seq,
    review_seq,
    role: review.role,
    report_sha256: review.report_sha256,
  } satisfies RiskBinding;
}

export function createRiskWaiver(
  ledger: LedgerReader,
  params: { task: string; repo: string; review: string; reason: string; revisit: string; session?: string },
) {
  const seq = Number(params.review);
  if (!/^\d+$/.test(params.review) || !Number.isSafeInteger(seq) || seq < 1)
    throw new Error("Risk waiver requires a positive safe integer in --review");
  const reason = redactSecrets(params.reason.trim());
  const revisit = redactSecrets(params.revisit.trim());
  if (!reason || !revisit) throw new Error("Risk waiver requires nonempty --reason and --revisit");
  const repo = canonicalRepoPath(ledger.workbenchRoot, params.repo);
  return withImmediateTx(ledger.db, () => {
    const binding = currentReview(ledger, params.task, repo, seq);
    const date = new Date();
    const day = String(date.getMonth() + 1).padStart(2, "0") + String(date.getDate()).padStart(2, "0");
    for (let attempt = 0; attempt < 100; attempt++) {
      const waiver_id = "rw-" + day + "-" + randomBytes(2).toString("hex");
      if (listRiskWaivers(ledger, { id: waiver_id }).length) continue;
      appendEventInTx(ledger.db, {
        task_id: binding.task_id,
        event_type: "RISK_WAIVER_CREATED",
        actor: "agent",
        session_id: params.session,
        repo,
        branch: binding.branch,
        sha: binding.head,
        payload: { ...binding, waiver_id, reason, revisit },
      });
      return listRiskWaivers(ledger, { id: waiver_id })[0];
    }
    throw new Error("Could not allocate a unique risk waiver ID");
  });
}

export function approveRiskWaiverFromPrompt(ledger: LedgerReader, id: string, session: string) {
  if (!session.trim() || /[\x00-\x1f\x7f]/.test(session))
    throw new Error("Risk waiver approval requires a valid session");
  return withImmediateTx(ledger.db, () => {
    const waiver = listRiskWaivers(ledger, { id })[0];
    if (!waiver || waiver.status !== "PENDING") throw new Error("Risk waiver is not PENDING: " + id);
    const binding = currentReview(ledger, waiver.task_id, waiver.repo, waiver.review_seq);
    if (
      waiver.branch !== binding.branch ||
      waiver.head !== binding.head ||
      waiver.freeze_seq !== binding.freeze_seq ||
      waiver.role !== binding.role ||
      waiver.report_sha256 !== binding.report_sha256
    )
      throw new Error("Risk waiver review binding changed");
    appendEventInTx(ledger.db, {
      task_id: waiver.task_id,
      event_type: "RISK_WAIVER_APPROVED",
      actor: "human",
      session_id: session,
      repo: waiver.repo,
      branch: waiver.branch,
      sha: waiver.head,
      payload: { waiver_id: id, created_seq: waiver.created_seq },
    });
    return listRiskWaivers(ledger, { id })[0];
  });
}

export function revokeRiskWaiver(ledger: LedgerReader, id: string, session?: string, reason?: string) {
  return withImmediateTx(ledger.db, () => {
    const waiver = listRiskWaivers(ledger, { id })[0];
    if (!waiver) throw new Error("Risk waiver not found: " + id);
    if (waiver.status !== "REVOKED")
      appendEventInTx(ledger.db, {
        task_id: waiver.task_id,
        event_type: "RISK_WAIVER_REVOKED",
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
    return listRiskWaivers(ledger, { id })[0];
  });
}

/** Resolve one approved waiver per unresolved review, subject to the original exact-branch binding. */
export function applicableReviewWaivers(
  ledger: LedgerReader,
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
