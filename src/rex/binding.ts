import type { Command } from "commander";

/** Register private native Action helpers without accessing a session or opening a ledger during help. */
export function registerBinding(rex: Command): void {
  rex
    .command("identity", { hidden: true })
    .requiredOption("--block <id>")
    .requiredOption("--observations <json>")
    .action(async (options: { block: string; observations: string }) => {
      const { identifySubmission } = await import("./submission");
      console.log(JSON.stringify(identifySubmission(options.block, options.observations)));
    });
  rex
    .command("prepare-submit", { hidden: true })
    .requiredOption("--identity <json>")
    .requiredOption("--observations <json>")
    .requiredOption("--kind <kind>")
    .requiredOption("--id <id>")
    .requiredOption("--action <action>")
    .requiredOption("--fingerprint <sha256>")
    .action(async (options: import("./submission").PrepareOptions) => {
      const { prepareSubmission } = await import("./submission");
      console.log(JSON.stringify(prepareSubmission(options)));
    });
  rex
    .command("cancel-submit", { hidden: true })
    .requiredOption("--identity <json>")
    .requiredOption("--token <token>")
    .action(async (options: { identity: string; token: string }) => {
      const { cancelSubmission } = await import("./submission");
      console.log(JSON.stringify(cancelSubmission(options.identity, options.token)));
    });
}
