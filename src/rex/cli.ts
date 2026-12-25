import type { Command } from "commander";
import { registerBinding } from "./binding";
import { registerNavigation } from "./navigation";
import { registerPending } from "./pending-cli";
import { registerSessions } from "./sessions-cli";
import type { AskOptions } from "./ask";

/** Attach Rex commands without probing the client or loading configuration during help. */
export function registerRexCommands(program: Command) {
  const rex = program.command("rex").description("Manage optional Rex native integration");
  for (const verb of ["install", "uninstall"] as const) {
    rex
      .command(verb)
      .description(verb === "install" ? "Install Forge Rex Actions" : "Remove managed Forge Rex Actions")
      .option("--config-dir <path>", "Select the Rex config directory")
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
    .description("Inspect Rex environment, API and managed Actions")
    .option("--json", "Print JSON")
    .action(async ({ json }: { json?: boolean }) => {
      const { rexStatus } = await import("./status");
      console.log(JSON.stringify(rexStatus(), null, json ? undefined : 2));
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
    .option("--timeout <seconds>", "Finite per-question timeout")
    .addHelpText(
      "after",
      '\nExamples:\n  forge ask --title "Choose" --options \'[{"label":"A"},{"label":"B"}]\' --json\n  forge ask --questions \'{"questions":[{"id":"name","question":"Name?"}]}\' --json',
    )
    .action(async (options: AskOptions) => {
      const { runAsk } = await import("./ask");
      runAsk(options);
    });
}
