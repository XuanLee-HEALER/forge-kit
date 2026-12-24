import type { Command } from "commander";
import { reportParseErrors } from "../cli-base/cli-options";

/** Register the full help tree without loading management handlers or UI resources. */
export function registerUiCommands(program: Command): void {
  const ui = program
    .command("ui")
    .description("Manage the local Forge Observatory and its workbench registrations")
    .addHelpText(
      "after",
      "\nRegistry: FORGE_UI_REGISTRY, then XDG_CONFIG_HOME/forge-kit/ui-registry.json, then ~/.config/forge-kit/ui-registry.json.\nExample: forge ui serve --cwd .",
    )
    .action((_options, command: Command) => command.outputHelp());

  // Actions load UI management on demand. The management module starts the separately built HTTP entry.
  ui.command("serve")
    .description("Run the loopback UI in the foreground")
    .option("--port <port>", "Listen on a decimal port from 1 to 65535", "4318")
    .option("--host <host>", "Listen on 127.0.0.1", "127.0.0.1")
    .option("--cwd <dir>", "Preview only this workbench (default: use the registry)")
    .addHelpText(
      "after",
      "\nAn occupied port or missing kit resources exits with an error.\nExample: forge ui serve --port 4319 --cwd .",
    )
    .action(async (options: { host?: string; port?: string; cwd?: string }) =>
      (await import("../ui/cli")).serveUi(options),
    );

  ui.command("install")
    .description("Install and load the macOS user LaunchAgent")
    .option("--port <port>", "Configure a decimal port from 1 to 65535", "4318")
    .addHelpText(
      "after",
      "\nRequires built kit resources and a macOS GUI session.\nExample: forge ui install --port 4319",
    )
    .action(async (options: { port?: string }) => (await import("../ui/cli")).installUi(options));

  ui.command("uninstall")
    .description("Unload and remove the macOS user LaunchAgent, retaining registrations")
    .addHelpText(
      "after",
      "\nIf launchd cannot unload the job, the command reports the observed state.\nExample: forge ui uninstall",
    )
    .action(async () => (await import("../ui/cli")).uninstallUi());

  ui.command("restart")
    .description("Restart an installed macOS user LaunchAgent")
    .addHelpText(
      "after",
      "\nA missing or unloaded LaunchAgent requires forge ui install.\nExample: forge ui restart",
    )
    .action(async () => (await import("../ui/cli")).restartUi());

  ui.command("status")
    .description("Show macOS LaunchAgent state, loopback URLs, and health metrics")
    .option("--json", "Print structured status with null for unknown values")
    .addHelpText(
      "after",
      "\nRequires macOS. A failed health probe leaves runtime metrics unknown.\nExample: forge ui status --json",
    )
    .action(async (options: { json?: boolean }) => (await import("../ui/cli")).statusUi(options));

  ui.command("register [dir]")
    .description("Register a workbench (default: current workbench)")
    .addHelpText(
      "after",
      "\nThe directory must resolve to a workbench with a valid name.\nExample: forge ui register ../workbench",
    )
    .action(async (directory: string | undefined) => (await import("../ui/cli")).registerUi(directory));

  ui.command("unregister [dir]")
    .description("Remove a workbench registration (default: current workbench)")
    .addHelpText(
      "after",
      "\nFor an offline workbench, pass its previously registered root.\nExample: forge ui unregister ../workbench",
    )
    .action(async (directory: string | undefined) => (await import("../ui/cli")).unregisterUi(directory));

  ui.command("list")
    .description("List registered workbenches and their online status")
    .option("--json", "Print a structured instance list")
    .addHelpText(
      "after",
      "\nAn unreadable or invalid registry produces an error.\nExample: forge ui list --json",
    )
    .action(async (options: { json?: boolean }) => (await import("../ui/cli")).listUi(options));

  ui.command("prune")
    .description("Remove registrations for confirmed missing roots")
    .addHelpText(
      "after",
      "\nRoots with unknown status and all workbench files are retained.\nExample: forge ui prune",
    )
    .action(async () => (await import("../ui/cli")).pruneUi());

  ui.command("open [dir]")
    .description("Open a workbench in the browser (default: current workbench)")
    .option("--no-ui-register", "Require an existing registration")
    .addHelpText(
      "after",
      `
By default, this registers the workbench or updates its existing registration.
With --no-ui-register, the workbench must already be registered.
The URL uses the configured service port. Start the service separately.
Run forge ui unregister <dir> to remove the registration.

Example: forge ui open . --no-ui-register`,
    )
    .action(async (directory: string | undefined, options: { uiRegister?: boolean }) =>
      (await import("../ui/cli")).openUi(directory, options),
    );

  for (const command of [ui, ...ui.commands]) {
    reportParseErrors(command, (error) => {
      const errors: Record<string, string> = {
        "commander.unknownCommand": "Unknown Forge UI command.",
        "commander.unknownOption": "Unknown Forge UI option.",
        "commander.optionMissingArgument": "A Forge UI option is missing its value.",
        "commander.excessArguments": "Unexpected Forge UI argument.",
      };
      const help = command === ui ? "forge ui --help" : `forge ui ${command.name()} --help`;
      throw new Error(`${errors[error.code] ?? "Invalid Forge UI arguments."} See ${help}.`);
    });
  }
}
