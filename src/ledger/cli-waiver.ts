import { parseArgs } from "node:util";
import { createWaiver, listWaivers, revokeWaiver, waiverIdPattern } from "./baseline-waivers";
import { lifecycleSession } from "./session";
import type { LedgerReader } from "./types";

const usage = `Usage:
  forge ledger waiver create --task <id> --repo <repo> --stage <stage> --sha <head> --reason <text> [--baseline-log <path>]
  forge ledger waiver list [--task <id>]
  forge ledger waiver revoke <id>

Approve in the main session with one standalone message: 批准 <waiver_id>
Run the targeted test on the same HEAD and freeze:
  forge verify --task <id> --repo <repo> --kind test -- <command>
Check the runner output for the intended tests. Even a zero-test run can pass the verification checks.
Run the configured stages again to capture every required stage:
  forge verify --task <id> --repo <repo>
Check before delivery:
  forge ledger readiness <id> --repo <repo>
Recheck the waiver after a change to HEAD, the freeze or the verification policy.`;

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
        reason: {type: "string"}, "baseline-log": {type: "string"},
      },
    });
    const {task, repo, stage, sha, reason} = values;
    if (!task || !repo || !stage || !sha || !reason) throw Error(usage);
    console.log(JSON.stringify(createWaiver(ledger, {
      task, repo, stage, sha, reason, baselineLog: values["baseline-log"], session: lifecycleSession(),
    }), null, 2));
  } else if (verb === "list") {
    const {values} = parseArgs({args: rest, options: {task: {type: "string"}}});
    console.log(JSON.stringify(listWaivers(ledger, {task: values.task}), null, 2));
  } else if (verb === "revoke" && rest.length === 1 && waiverIdPattern.test(rest[0])) {
    console.log(JSON.stringify(revokeWaiver(ledger, rest[0], lifecycleSession()), null, 2));
  } else throw Error(usage);
}
