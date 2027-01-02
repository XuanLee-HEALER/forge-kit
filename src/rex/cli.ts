import { type Command, Option } from "commander";
import { preserveOptionValueSyntax } from "../cli-base/cli-options";
import { registerBinding } from "./binding";
import { registerNavigation } from "./navigation";
import { registerPending } from "./pending-cli";
import { registerSessions } from "./sessions-cli";
import type { AskOptions } from "./ask";
import type { HandoffReceipt, RelayOutcome } from "./automation-receipts";
import type { RelayOptions } from "./relay-automation";

/** Attach Rex commands without probing the client or loading configuration during help. */
export function registerRexCommands(
  program: Command,
  actions: {
    independentRelay: (task: string, options: RelayOptions) => Promise<RelayOutcome>;
    independentHandoff: (task: string, to: string, note?: string) => Promise<HandoffReceipt>;
  },
) {
  const rex = program.command("rex").description("Manage optional Rex native integration");
  for (const verb of ["install", "uninstall"] as const) {
    rex
      .command(verb)
      .description(verb === "install" ? "Install Forge Rex Actions" : "Remove managed Forge Rex Actions")
      .option("--config-dir <path>", "Select the config directory (default: ~/.config/rex)")
      .option("--no-reload", "Skip Rex config reload")
      .action(async (options: { configDir?: string; reload: boolean }) => {
        const { configDir, modifyInstallation } = await import("./installation");
        const result = modifyInstallation(verb === "install", configDir(options.configDir), options.reload);
        console.log(JSON.stringify(result, null, 2));
        if (result.reload === "failed")
          console.error("Rex configuration files updated; retry rex config reload.");
      });
  }
  rex
    .command("status")
    .description("Inspect Rex environment, API and managed Actions (default config directory only)")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      "\nFORGE_REX_ASK=off, 0 or false disables question capability probes; environment and installation facts are still reported.\n" +
        "Codex 0.180+ may ignore pane-specific variables when using a shared app-server-daemon. For one pane, use FORGE_REX_ASK=off codex --no-daemon.",
    )
    .action(async ({ json }: { json?: boolean }) => {
      const { rexStatus } = await import("./status");
      console.log(JSON.stringify(rexStatus(), null, json ? undefined : 2));
    });
  preserveOptionValueSyntax(rex.command("relay <task_id>"), true)
    .description("Start a new Codex session from the current committed relay")
    .addOption(
      new Option("--layout <layout>", "Rex split (default) or tab (new window)").choices(["split", "tab"]),
    )
    .option("--focus", "Focus the new Rex pane")
    .option("--json", "Print a single JSON receipt")
    .allowExcessArguments(false)
    .action(async (task, options) => {
      const { receipt, ok } = await actions.independentRelay(task, options);
      console.log(JSON.stringify(receipt, null, options.json ? undefined : 2));
      if (!ok) process.exitCode = 1;
    });
  preserveOptionValueSyntax(rex.command("handoff <task_id>"), true)
    .description("Submit the current handoff witness to one live Rex session")
    .requiredOption("--to <target>", "Full session name, session ID or block ID")
    .option("--note <text>", "Fact data for the notification")
    .option("--json", "Print a single JSON receipt")
    .allowExcessArguments(false)
    .action(async (task, options) => {
      const result = await actions.independentHandoff(task, options.to, options.note);
      console.log(JSON.stringify(result, null, options.json ? undefined : 2));
      if (result.status !== "dispatched") process.exitCode = 1;
    });
  registerPending(rex);
  registerSessions(rex);
  registerBinding(rex);
  registerNavigation(rex);
  program
    .command("ask")
    .description("Ask the operator through Rex native UI")
    .option("--json", "Print a single JSON result")
    .option("--questions <json>", "Question wizard (request_user_input format)")
    .option("--title <text>", "Single question title")
    .option("--options <json>", "Array of options with label and description")
    .option("--multiple", "Allow multiple selections")
    .option("--allow-other", "Allow custom text in a single-choice question")
    .option("--placeholder <text>", "Free text placeholder")
    .option("--value <text>", "Initial free text")
    .option("--timeout <seconds>", "Per-question timeout: positive, at most 3600 seconds (default: 120)")
    .addHelpText(
      "after",
      `
Examples:
  forge ask --title "Choose" --options '[{"label":"A"},{"label":"B"}]' --json
  forge ask --questions '{"questions":[{"id":"name","question":"Name?"}]}' --json

Single-question answers use the key "question". Wizard answers use the supplied question IDs.
Option IDs default to "1", "2", ...; explicit IDs must be unique strings within each question.
--multiple and --allow-other are mutually exclusive and require options.

JSON result (exit 0):
  {"status":"answered","answers":{"question":{"kind":"option","option_id":"1","label":"A"}},"interrupted_question_id":null,"detail":null}
  Other answer kinds: {"kind":"options","option_ids":["1"],"labels":["A"]},
  {"kind":"other","text":"custom choice"}, {"kind":"text","text":"free text"}.
JSON result after an interrupted wizard (exit 1):
  {"status":"cancelled","answers":{"env":{"kind":"option","option_id":"1","label":"A"}},"interrupted_question_id":"name","detail":null}
Other incomplete statuses: timeout, no_client, unsupported, busy, failed.
Read stdout for partial answers even on exit 1; invalid input may exit 1 without JSON.
Diagnostics go to stderr. Detail is a string or null. Only answered means all questions are complete.
FORGE_REX_ASK=off, 0 or false disables native questions (case-insensitive, ignoring surrounding whitespace).
Valid requests then return no_client with detail=disabled (exit 1). Ask in chat or use the native question tool.
Unset FORGE_REX_ASK to restore normal question routing.
Codex 0.180+ may ignore pane-specific variables when using a shared app-server-daemon.
For one pane, use FORGE_REX_ASK=off codex --no-daemon.`,
    )
    .action(async (options: AskOptions) => {
      const { runAsk } = await import("./ask");
      runAsk(options);
    });
}
