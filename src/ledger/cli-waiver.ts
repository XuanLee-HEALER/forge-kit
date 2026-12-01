import { parseArgs } from "node:util";
import { findWorkbenchRoot } from "../config";
import { createWaiver, listWaivers, revokeWaiver, waiverIdPattern } from "./baseline-waivers";
import { lifecycleSession } from "./session";
import { Ledger } from "./store";

const usage = `Usage:
  forge waiver create --task <id> --repo <repo> --stage <stage> --sha <head> --reason <text> [--baseline-log <path>]
  forge waiver list [--task <id>]
  forge waiver revoke <id>

Approve in the main session with one standalone message: 批准 <waiver_id>`;

export function waiverCli(args: string[]) {
  const [verb, ...rest] = args;
  if (!verb || verb === "--help" || rest.includes("--help")) {
    console.log(usage);
    return;
  }
  const ledger = new Ledger(findWorkbenchRoot());
  try {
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
  } finally {
    ledger.closeDb();
  }
}
