import { randomBytes } from "node:crypto";
import { canonicalRepoPath } from "../../workbench/config";
import { redactSecrets } from "../../shared/redact";
import { readReviewReceipt } from "./review-receipt";
import { getSpecState } from "../spec/spec-state";
import { appendEventInTx, withImmediateTx } from "../transactions";
import type { EventRecord, LedgerReader } from "../types";

import { branchHead, isBlockedL3Review, listRiskWaivers, type RiskBinding } from "./risk-waivers-read";

export {
  applicableReviewWaivers,
  listRiskWaivers,
  riskWaiverIdPattern,
  type AppliedReviewWaiver,
} from "./risk-waivers-read";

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
