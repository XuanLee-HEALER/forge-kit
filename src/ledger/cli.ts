import { costCli } from "../audit/cost";
import { lifecycleSession } from "./session";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { findWorkbenchRoot } from "../config";
import { evidenceCommands } from "./cli-evidence";
import { queryCommands } from "./cli-queries";
import { readinessCli } from "./cli-readiness";
import { runbookCommands, runbookUsage } from "./cli-runbook";
import { taskCommands } from "./cli-tasks";
import { waiverCli, waiverHelp } from "./cli-waiver";
import { fastTrackCommand } from "./fast-track";
import { handoff, resume } from "./handoff";
import { releaseCommand } from "./release";
import { telemetryCli } from "./stats";
import { Ledger } from "./store";
import { ledgerDbPath } from "./types";

const commands: Record<string, (ledger: Ledger, rest: string[]) => void> = {
  ...taskCommands,
  ...evidenceCommands,
  ...queryCommands,
  ...runbookCommands,
  readiness: readinessCli,
  waiver: waiverCli,
};

const commandHelp = {
  handoff: `Usage: forge ledger handoff <task-id> [--session-id <id>] [--sql <host>:<path>]... [--rollback <note>]
Hand off an OPEN PR or rollout task. Each attachment needs a verified HEAD, an independent
review and a matching PR receipt from forge ledger pr-sync. Run forge ledger readiness
to check required_evidence on each attached HEAD and resolve blockers before handoff.
Use --sql once per file. SQL in an attached checkout must match its verified commit.
Read back the HANDED_OFF task and publish its Forge-Task, Verified-Head and Ledger-Tip witnesses.
To make changes after handoff: forge ledger resume <task-id> [--reason <note>].`,
  release: `Usage: forge ledger release <operation>
  create --title <text> [--from-handoffs | --tasks <id,...> | --prs <repo#num,...>] [--order <repo,...>]
    Use at most one selector. The default selects available handoffs. Selecting a PR includes
    every attachment of its handoff. An active release already owning a handoff prevents reuse.
  status [<release-id>]       List releases or inspect the selected release.
  verify <release-id>         Check live PRs against their handoffs and refresh merge state.
  runbook <release-id> [--tag <repo>:<tag>:<sha>]... [--kubectl "<command>"]...
    Verify the release first. Approve the runbook in the main session before acting on it.
  observe <release-id>        Record configured delivery observers' results for an approved release.
  complete <release-id> [--summary <text>]
    Requires merged PRs, any linked runbook approved and completed, and applicable delivery
    receipts. Record each SQL/tag/kubectl result against its release item and execution action.
    For a successful action, run forge ledger record <task> --kind prod --repo <repo>
    --branch <branch> --sha <handoff-sha> --status pass --summary <result> --meta '{"runbook_id":"<rb-id>","action_id":"<execution_actions ID>"}'.
    Record a failed action with --status fail and its actual result.
  cancel <release-id>         Cancel a DRAFT or VERIFIED release.`,
  record: `Usage: forge ledger record <task-id> --kind <kind> --summary <text> [--status <status>]
    [--repo <repo>] [--branch <branch>] [--sha <commit>] [--meta '<JSON object>']
Manual attestations: prod, verify, deploy, smoke, manual, note. Status: pass, fail, fallback,
or info (default). For configured required_evidence, supply the attached --repo, --branch,
full --sha, --status pass or fail, and a nonempty summary. Readiness checks the current binding.
Use forge verify for executable evidence and forge ledger review-record for independent reviews.`,
  readiness: `Usage: forge ledger readiness <task-id> [--repo <repo>] [--json]
Check all attached HEADs of an OPEN task, or limit the check to one attached repository.
The JSON report includes bindings, required_evidence, applicable baseline waivers and missing items.
When the review policy can be evaluated, each binding includes required_review_roles for its HEAD.
Each listed role must cover the task baseline through that HEAD. An empty list uses the default
review gate requiring continuous coverage by at least one role.
Exit 0 means ready for pre-delivery checks. Exit 1 reports gaps. Runbook creation also checks
required CI for its proposed actions. Run verification and collect missing evidence before delivery.`,
};

export async function runLedgerCli(args = process.argv.slice(2)): Promise<void> {
  const [cmd, ...rest] = args;
  const USAGE = `Usage: forge ledger <command> [options]
Commands:
  open         [--session-id <id>] --id <id> --title <title> --endpoint <investigation|local|pr|prod|instance-endpoint> --depth <targeted|full> [--repo <r> --branch <b> --base <sha> --head <sha> --worktree <p>]
  attach       <task_id> --repo <r> --branch <b> [--base <sha> --head <sha> --worktree <p>]
  detach       <task_id> --repo <r> --branch <b> [--reason <text>]
  reopen       <task_id> [--session-id <id>] [--endpoint <ep>] [--depth <d>] [--reason <text>]
  set-endpoint <task_id> --endpoint <ep> [--reason <text>]
  retarget     <task_id> --endpoint <local|pr|fat|prod> [--depth <targeted|full>] --reason <text>
  freeze      <task_id> [--spec-dir <dir>] [--lock-tests <glob>]...
  amend       <task_id> --scope <requirement|invariant|tech_spec|test_spec> --reason <text>
  spec-status <task_id>
  decide      <task_id> --key <k> --summary <text> [--supersedes <seq>]
  blocker   <task_id> <open|close> --id <bid> --summary <text>
  record    <task_id> --kind <prod|verify|deploy|smoke|manual|note> --status <pass|fail|fallback|info> --summary <text> [--repo <r> --branch <b> --sha <sha> --meta <json>]
  record    <task_id> --repo <r> --branch <b> --sha <full-head> --kind <configured-evidence> --status <pass|fail> --summary <text>
  reviews <task_id>
  pr-sync <task_id> --repo <repo> [--pr <number-or-url>] [--branch <branch>]
  review-record <task_id> [--repo <repo>] [--branch <branch>] --role <business|quality|simplify|comments> --base <sha> --head <sha> --status <pass|blocked|incomplete> --report <file> --summary <text> [--session-id <id>] [--model <name>] [--effort <level>]
                To resolve a failed review, cite its #N or seq N in --summary and explain each fix and its verification in the report.
  exempt    --repo <r> --branch <b> --reason <text> [--sha <sha> --ttl-hours <n>]
  status    [--task <id>] [--repo <r> --branch <b>] [--json]
  readiness <task_id> [--repo <repo>] [--json]
             Check attached HEADs and pre-delivery evidence. Exits 1 when readiness has gaps.
             JSON bindings show required_review_roles when the review policy can be evaluated.
             Runbook creation checks CI for the proposed actions.
  waiver     <create|list|revoke> [options] (see forge ledger waiver --help)
  query     [--q <fts>] [--repo <r>] [--status <OPEN|HANDED_OFF|CLOSED|CANCELLED>] [--since <iso>] [--json]
  fast-track prepare <task_id> --to <endpoint> --paths <globs> [--runbook <rb-id>] [--repos <repos>] [--ttl <minutes>]
  fast-track status [<id>] [--task <task_id>]
  fast-track revoke <id> [--reason <reason>] (PENDING)
  ACTIVE: send "快轨撤销 <id>" as the entire message in the approving root session.
          Inspect the receipt and target for any claimed action.
  handoff   <task_id> [--session-id <id>] [--sql host:path ...] [--rollback note]
  resume    <task_id> [--reason note]
  release   create --title text [--from-handoffs | --tasks ids | --prs repo#num,...] [--order repos]\n            PR selectors include every attachment of the selected handoff.
  release   verify|runbook|observe|complete|cancel <release_id> | status [release_id]
            For each executed SQL/tag/kubectl action, record its result on a release item:
            record <task> --kind prod --repo <repo> --branch <branch> --sha <handoff-sha> --status pass --summary <result> --meta '{"runbook_id":"<rb-id>","action_id":"<execution_actions ID>"}'
            For a release_observers item, run forge ledger release observe <release_id> after the target confirms delivery.
            For a prod item without an observer, record delivery at its handoff SHA with the same command, omitting --meta.
  stats     [--days N] [--json]
  tip       <task_id>
  verify-tip <task_id>@<hash> | --task <id> --tip <hash>
  verify    [--task <id>] [--json]
  close     <task_id> [--session-id <id>] [--summary <text>] [--no-archive] [--force-incomplete --reason <text>]
  archive   <task_id> [--session <id>] [--no-trace]
              --no-trace replaces the archive with summaries only and removes its existing trace.
  cost      [<task_id>] [--days N] [--json]
  cancel    <task_id> --reason <text>
  prune     --before <days> [--apply] | --runs-only [--apply] | --audit-traces-only [--apply]
  runbook   <create|show|list|complete|revoke> [options]`;

  if (cmd === "waiver" && waiverHelp(rest)) return;
  const helpRequested = rest.includes("--help") || rest.includes("-h");
  if (cmd === "runbook" && (!rest.length || helpRequested)) {
    console.log(runbookUsage);
    return;
  }
  if (helpRequested && Object.hasOwn(commandHelp, cmd)) {
    console.log(commandHelp[cmd as keyof typeof commandHelp]);
    return;
  }
  if (!cmd || cmd === "--help" || cmd === "-h" || helpRequested) {
    console.log(USAGE);
    return;
  }

  const root = findWorkbenchRoot();
  if (cmd === "cost") return costCli(root, rest);
  if (cmd === "readiness" && !existsSync(ledgerDbPath(root))) throw Error("No task ledger in this workbench");
  const telemetry = ["stats","tip","verify-tip"].includes(cmd);
  const releaseStatus = (cmd === "release" || cmd === "fast-track") && rest[0] === "status";
  if (releaseStatus && !existsSync(ledgerDbPath(root))) {
    if (cmd==="fast-track") parseArgs({args:rest.slice(1),allowPositionals:true,options:{task:{type:"string"}}});
    else if (rest.length !== 1) throw Error("Unknown release or invalid status arguments");
    console.log("[]");
    return;
  }
  const ledger = new Ledger(root, {readonly:telemetry || releaseStatus || cmd === "reviews" || cmd === "readiness"});
  try {
    if (telemetry) return telemetryCli(ledger,cmd,rest);
    if (cmd === "fast-track") {
      console.log(JSON.stringify(fastTrackCommand(ledger,rest), null, 2));
      return;
    }
    if (cmd === "release") {
      const result = releaseCommand(ledger,rest);
      console.log(JSON.stringify(result,null,2));
      if ("ok" in result && !result.ok) process.exitCode = 1;
      return;
    }
    if (cmd === "resume" || cmd === "handoff") {
      const [id,...args] = rest;
      if (!id) throw Error("Expected task ID");
      const result = cmd === "resume"
        ? resume(ledger,id,parseArgs({args,options:{reason:{type:"string"}}}).values.reason)
        : (() => {
            const { values } = parseArgs({
              args,
              options: {
                "session-id": { type: "string" },
                sql: { type: "string", multiple: true },
                rollback: { type: "string" },
              },
            });
            return handoff(ledger, id, values.sql ?? [], values.rollback, undefined,
              lifecycleSession(values["session-id"]));
          })();
      console.log(JSON.stringify(result,null,2));
      return;
    }
    const handler = Object.hasOwn(commands, cmd) && commands[cmd];
    if (!handler) throw new Error(`Unknown ledger command: ${cmd}`);
    handler(ledger, rest);
  } finally {
    ledger.closeDb();
  }
}
