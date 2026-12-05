import { waiverUsage } from "./command-help";
import { createWaiver, listWaivers, revokeWaiver, waiverIdPattern } from "./baseline-waivers";
import { lifecycleSession } from "./session";
import type { LedgerReader } from "./types";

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
  },
) {
  const { task, repo, stage, evidence, sha, reason, baselineLog } = values;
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
  console.log(JSON.stringify(listWaivers(ledger, { task: values.task }), null, 2));
}

export function revokeWaiverCli(ledger: LedgerReader, id: string | undefined) {
  if (id === undefined || !waiverIdPattern.test(id)) throw new Error(waiverUsage);
  console.log(JSON.stringify(revokeWaiver(ledger, id, lifecycleSession()), null, 2));
}
