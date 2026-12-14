import type { Command } from "commander";

export const fastTrackHelp = `ACTIVE: send "快轨撤销 <id>" as the entire message in the approving root session.
        Inspect the receipt and target for any claimed action.`;

export function fastTrackCommands(parent: Command) {
  const prepare = parent
    .command("prepare [task_id]")
    .allowExcessArguments(false)
    .description("Prepare a fast-track authorization")
    .usage(
      "<task_id> --paths <globs> [--to <endpoint>] [--runbook <rb-id>] [--repos <repos>] [--ttl <minutes>]",
    )
    .option("--to <endpoint>", "Defaults to the task delivery endpoint.")
    .option("--paths <globs>")
    .option("--repos <repos>")
    .option("--ttl <minutes>")
    .option("--runbook <rb-id>");
  const status = parent
    .command("status [id]")
    .allowExcessArguments(false)
    .description("List or inspect fast-track authorizations")
    .usage("[<id>] [--task <task_id>]")
    .option("--task <task_id>");
  const revoke = parent
    .command("revoke [id]")
    .allowExcessArguments(false)
    .description("Revoke a PENDING fast-track authorization")
    .usage("<id> [--reason <reason>]")
    .option("--reason <reason>");
  return { prepare, status, revoke };
}
