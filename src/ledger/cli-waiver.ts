import { parseArgs } from "node:util";
import { createWaiver, listWaivers, revokeWaiver, waiverIdPattern } from "./baseline-waivers";
import { lifecycleSession } from "./session";
import type { LedgerReader } from "./types";

const usage = `Usage:
  forge ledger waiver create --task <id> --repo <repo> --stage <stage> --sha <head> --reason <text> [--baseline-log <path>]
  forge ledger waiver create --task <id> --repo <repo> --evidence <configured-kind> --sha <head> --reason <text>
  forge ledger waiver list [--task <id>]
  forge ledger waiver revoke <id>

Choose exactly one of --stage and --evidence. --baseline-log applies only to --stage.
Stage creation requires an actual configured-stage failure at the current frozen HEAD.
Approve in the main session with one standalone message: 批准 <waiver_id>
To approve multiple waivers in one standalone message, use 批准 <waiver_id1> <waiver_id2>
For a stage waiver, run the targeted test on the same HEAD and freeze:
  forge verify --task <id> --repo <repo> --kind test -- <command>
Check the runner output for the intended tests. Even a zero-test run can pass the verification checks.
Run the configured stages again to capture every required stage:
  forge verify --task <id> --repo <repo>
Check before delivery:
  forge ledger readiness <id> --repo <repo>
A stage waiver can cover the same task, repo, branch, stage, policy and environment across
HEAD or freeze changes when the rerun has a nonempty subset of its approved failure
fingerprints and a valid targeted test. New or uncomparable failures require attention.
Legacy stages without fingerprints and all evidence waivers use their exact HEAD and freeze.
Revoke a waiver to invalidate it before delivery.`;

export function waiverHelp(args: string[]) {
  if (args.length && !args.some(arg => arg === "--help" || arg === "-h")) return false;
  console.log(usage);
  return true;
}

export function waiverCli(ledger: LedgerReader, args: string[]) {
  const [verb, ...rest] = args;
  if (verb === "create") {
    const {values} = parseArgs({
      args: rest,
      options: {
        task: {type: "string"}, repo: {type: "string"}, stage: {type: "string"}, sha: {type: "string"},
        reason: {type: "string"}, evidence: {type: "string"}, "baseline-log": {type: "string"},
      },
    });
    const {task, repo, stage, evidence, sha, reason, "baseline-log": baselineLog} = values;
    if (!task || !repo || !sha || !reason || (stage === undefined) === (evidence === undefined)) throw Error(usage);
    const common = {task, repo, sha, reason, session: lifecycleSession()};
    if (stage) {
      const waiver = createWaiver(ledger, {...common, stage, baselineLog});
      if (!("failure_fingerprint" in waiver)) console.error("No failure fingerprint could be extracted from the official log for stage " + stage +
        ". This waiver applies only to the current HEAD and freeze. Configure failure_parser for precise baseline matching. See forge instance contract failure_parser");
      console.log(JSON.stringify(waiver, null, 2));
    } else if (evidence && baselineLog === undefined) console.log(JSON.stringify(createWaiver(ledger, {...common, evidence}), null, 2));
    else throw Error(usage);
  } else if (verb === "list") {
    const {values} = parseArgs({args: rest, options: {task: {type: "string"}}});
    console.log(JSON.stringify(listWaivers(ledger, {task: values.task}), null, 2));
  } else if (verb === "revoke" && rest.length === 1 && waiverIdPattern.test(rest[0])) {
    console.log(JSON.stringify(revokeWaiver(ledger, rest[0], lifecycleSession()), null, 2));
  } else throw Error(usage);
}
