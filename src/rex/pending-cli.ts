import { type Command, Option } from "commander";

/** Register the read-only pending projection on the existing Commander tree. */
export function registerPending(rex: Command) {
  rex
    .command("pending")
    .description("List pending approvals and revocable authorizations")
    .option("--json", "Output JSON")
    .option(
      "--session <session-id>",
      "Check session-specific delivery, revocation and linked fast-track eligibility",
    )
    .addOption(new Option("--kind <kind>").hideHelp())
    .addOption(new Option("--id <id>").hideHelp())
    .addOption(new Option("--action <action>").hideHelp())
    .addHelpText(
      "after",
      `
JSON result: {"workbench_root":"/path/to/workspace","pending":[],"revocable":[]}
Entries contain kind, id, task_ids, status, actions, target, summary, scope, versions,
risk, impact, timing and fingerprint. Inapplicable display fields are null.
If verification is interrupted, an unverified array names the affected approval
candidates (kind, id and action). Independently checked items remain available.
Without --session, candidates cover the whole workbench. Use the Codex main session ID
for session-specific eligibility. An approved linked runbook must be unexpired and
belong to that session for linked fast-track approval. Final approval still requires
confirmation and the existing prompt hook's checks.`,
    )
    .action(
      async (options: { json?: boolean; session?: string; kind?: string; id?: string; action?: string }) => {
        const { readPending } = await import("./pending");
        const { findWorkbenchRoot } = await import("../workbench/config");
        const { nativeDirective } = await import("./native-directive");
        const selection =
          options.kind !== undefined || options.id !== undefined || options.action !== undefined
            ? nativeDirective(options.kind, options.id, options.action)
            : undefined;
        const result = readPending(findWorkbenchRoot(), options.session, selection);
        if (options.json) console.log(JSON.stringify(result));
        else if (!result.unverified?.length && !result.pending.length && !result.revocable.length)
          console.log("No pending approvals or revocable authorizations.");
        else
          for (const [label, items] of [
            ["Pending", result.pending],
            ["Revocable", result.revocable],
          ] as const) {
            console.log(label);
            for (const item of items) console.log(JSON.stringify(item));
          }
        if (result.unverified?.length && !options.json) {
          console.log("Incomplete verification: the following approvals are unverified.");
          for (const item of result.unverified) console.log(JSON.stringify(item));
        }
      },
    );
}
