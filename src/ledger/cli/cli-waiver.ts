import { waiverUsage } from "./command-help";
import { createWaiver, listWaivers, revokeWaiver, waiverIdPattern } from "../review/baseline-waivers";
import {
  createRiskWaiver,
  listRiskWaivers,
  revokeRiskWaiver,
  riskWaiverIdPattern,
} from "../review/risk-waivers";
import { lifecycleSession } from "../session";
import type { LedgerReader } from "../types";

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
  },
) {
  const { task, repo, stage, evidence, sha, reason, baselineLog, review, revisit } = values;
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
      session: lifecycleSession(),
    });
    console.log(JSON.stringify(waiver, null, 2));
    return;
  }
  if (revisit !== undefined) throw new Error(waiverUsage);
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
}

export function listWaiversCli(ledger: LedgerReader, values: { task?: string }) {
  const waivers = [...listWaivers(ledger, values), ...listRiskWaivers(ledger, values)];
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
