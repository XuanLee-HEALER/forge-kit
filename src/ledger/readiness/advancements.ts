import { readGitBranchHead } from "../../git/range-changes";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import type { Context } from "./readiness-context";
import type { collectEvidence } from "./readiness-evidence";
import { waiverForEvidence } from "../review-facts/baseline-waivers-read";
import {
  advancementEventType,
  advancementProof,
  errorMessage,
  projectAdvancement,
} from "./advancement-proof";

/** Fill eligible verification gaps and keep every existing record visible, including invalid history.
 * Delivery callers may supply the candidate head after independently checking its pinned branch or merged PR.
 */
export function applyAdvancements(
  ctx: Context,
  evidence: ReturnType<typeof collectEvidence>,
  checkedCandidate?: string,
) {
  const { ledger, params, attachments, requiredKinds, waiverBinding, specState, getWaivers } = ctx;
  if (attachments.length !== 1) return;
  const [attachment] = attachments;
  const hasAdvancements = ledger.db
    .query("SELECT 1 FROM events WHERE task_id=? AND repo=? AND branch=? AND event_type=? LIMIT 1")
    .get(params.task_id, attachment.repo, attachment.branch, advancementEventType);
  if (!hasAdvancements) return;

  const { byBranch, latestRequired } = evidence;
  const events = ledger.getTaskEvents(params.task_id);
  let records: ReturnType<typeof advancementProof>["projections"];
  try {
    const dir = params.checkoutDir ?? resolveTaskCheckout(ledger.workbenchRoot, attachment).dir;
    const live = checkedCandidate ?? readGitBranchHead(dir, attachment.branch);
    records = advancementProof(ctx, attachment, dir, live, events).projections;
  } catch (error) {
    return events
      .filter(
        (event) =>
          event.event_type === advancementEventType &&
          event.repo === attachment.repo &&
          event.branch === attachment.branch,
      )
      .map((event) => projectAdvancement(event, false, errorMessage(error)));
  }

  const branch = byBranch.get(attachment.branch) ?? { checks: new Map<string, string>() };
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    if (!record.valid || record.sha !== params.head_sha || !record.kind) continue;
    const kind = record.kind;
    if (
      kind === "verify" &&
      ctx.requireFullVerification &&
      !branch.checks.has(kind) &&
      ![...byBranch.values()].some(({ checks }) => checks.get(kind) === "fail")
    ) {
      branch.checks.set(kind, "pass");
      if (record.root_receipt_seq !== undefined)
        branch.carriedVerification = {
          repo: attachment.repo,
          branch: attachment.branch,
          head: params.head_sha,
          kind,
          receipt_seq: record.root_receipt_seq,
          source: "advanced",
          advancement_seq: record.seq,
        };
      byBranch.set(attachment.branch, branch);
      record.accepted = true;
    }
    if (
      requiredKinds.has(kind) &&
      !latestRequired.has(kind) &&
      waiverBinding &&
      specState.state === "FROZEN" &&
      !waiverForEvidence(getWaivers(), waiverBinding, kind)
    ) {
      latestRequired.set(kind, {
        seq: record.seq,
        status: "pass",
        source: "advanced",
        root_receipt_seq: record.root_receipt_seq,
      });
      record.accepted = true;
    }
  }
  return records;
}
