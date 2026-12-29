import { notifyRex } from "../../rex/notify";
import { waiverUsage } from "./command-help";
import {
  createWaiver,
  listWaivers,
  revokeWaiver,
  waiverIdPattern,
} from "../../ledger/review/baseline-waivers";
import {
  createRiskWaiver,
  listRiskWaivers,
  revokeRiskWaiver,
  riskWaiverIdPattern,
  readTaskReviewWaivers,
} from "../../ledger/review/risk-waivers";
import { lifecycleSession } from "../../ledger/base/session";
import type { LedgerReader } from "../../ledger/base/types";

export function createWaiverCli(
  ledger: LedgerReader,
  values: {
    task?: string;
    repo?: string;
    stage?: string;
    sha?: string;
    reason?: string;
    evidence?: string;
    baselineLog?: string;
    review?: string;
    revisit?: string;
    disposition?: string;
  },
) {
  const { task, repo, stage, evidence, sha, reason, baselineLog, review, revisit, disposition } = values;
  if (review !== undefined) {
    if (
      !task ||
      !repo ||
      reason === undefined ||
      revisit === undefined ||
      stage !== undefined ||
      evidence !== undefined ||
      sha !== undefined ||
      baselineLog !== undefined
    )
      throw new Error(waiverUsage);
    const waiver = createRiskWaiver(ledger, {
      task,
      repo,
      review,
      reason,
      revisit,
      disposition,
      session: lifecycleSession(),
    });
    console.log(JSON.stringify(waiver, null, 2));
    notifyRex("blocked", "permission");
    return;
  }
  if (revisit !== undefined || disposition !== undefined) throw new Error(waiverUsage);
  if (!task || !repo || !sha || !reason || (stage === undefined) === (evidence === undefined))
    throw new Error(waiverUsage);
  const common = { task, repo, sha, reason, session: lifecycleSession() };
  if (stage) {
    const waiver = createWaiver(ledger, { ...common, stage, baselineLog });
    if (!("failure_fingerprint" in waiver))
      console.error(
        "No failure fingerprint could be extracted from the official log for stage " +
          stage +
          ". This waiver applies only to the current HEAD and freeze. Configure failure_parser for precise baseline matching. See forge instance contract failure_parser",
      );
    console.log(JSON.stringify(waiver, null, 2));
  } else if (evidence && baselineLog === undefined)
    console.log(JSON.stringify(createWaiver(ledger, { ...common, evidence }), null, 2));
  else throw new Error(waiverUsage);
  notifyRex("blocked", "permission");
}

export function listWaiversCli(ledger: LedgerReader, values: { task?: string }) {
  const reviews = listRiskWaivers(ledger, values);
  const effective = new Set(
    [...new Set(reviews.map(({ task_id }) => task_id))]
      .flatMap((task) => readTaskReviewWaivers(ledger, task))
      .map(({ waiver_id }) => waiver_id),
  );
  const waivers = [
    ...listWaivers(ledger, values),
    ...reviews.map((review) => ({ ...review, effective: effective.has(review.waiver_id) })),
  ];
  console.log(JSON.stringify(waivers, null, 2));
}

export function revokeWaiverCli(ledger: LedgerReader, id: string | undefined, reason?: string) {
  if (id === undefined) throw new Error(waiverUsage);
  const revoke = waiverIdPattern.test(id)
    ? revokeWaiver
    : riskWaiverIdPattern.test(id)
      ? revokeRiskWaiver
      : null;
  if (!revoke) throw new Error(waiverUsage);
  console.log(JSON.stringify(revoke(ledger, id, lifecycleSession(), reason), null, 2));
}
