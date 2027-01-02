import { Command, CommanderError } from "commander";
import { version } from "../../package.json";
import { registerApplyCommands } from "../apply/cli";
import { auditRefreshWorkerCommand } from "../rollout/refresh-budget";
import {
  CliParseFailure,
  currentWorkbench,
  installStandardParseErrors,
  reportParseErrors,
} from "../cli-base/cli-options";
import { registerToolCommands } from "./cli-tools";
import { registerUiCommands } from "./cli-ui";
import { registerWorkbenchCommands } from "./cli-workbench";
import { registerLedgerCommands } from "./ledger/commands";
import { registerRexCommands } from "../rex/cli";
import { registerRuntimeCommands } from "../rt/commands";

export { findKitRoot } from "../workbench/kit-root";
export type { DoctorIssue } from "../workbench-ops/doctor";

// Preserve the synchronous library entry points without loading their modules
// when registering the command tree or printing help.
type DoctorApi = typeof import("../workbench-ops/doctor");
type InstallApi = typeof import("../workbench-ops/install");
type ReposApi = typeof import("../workbench-ops/repos");

/** Install a release into a target directory through the synchronous library entry point. */
export const initWorkbench: InstallApi["initWorkbench"] = (...args) =>
  (require("../workbench-ops/install") as InstallApi).initWorkbench(...args);
/** Refresh an existing installation and return its resulting lock and preserved paths. */
export const syncWorkbench: InstallApi["syncWorkbench"] = (...args) =>
  (require("../workbench-ops/install") as InstallApi).syncWorkbench(...args);
/** Inspect an installation and return its health, issues and extension hints. */
export const doctorWorkbench: DoctorApi["doctorWorkbench"] = (...args) =>
  (require("../workbench-ops/doctor") as DoctorApi).doctorWorkbench(...args);
/** Report configured and trusted hook counts, including whether the trust check could run. */
export const checkCodexHooksTrust: DoctorApi["checkCodexHooksTrust"] = (...args) =>
  (require("../workbench-ops/doctor") as DoctorApi).checkCodexHooksTrust(...args);
/** Register a local primary checkout and return its repository card and registration status. */
export const addRepo: ReposApi["addRepo"] = (...args) =>
  (require("../workbench-ops/repos") as ReposApi).addRepo(...args);

function createProgram() {
  const program = new Command("forge")
    .version(version, "--version")
    .description("forge-kit CLI")
    .usage("[options] [command]")
    .enablePositionalOptions()
    .showSuggestionAfterError(false)
    .argument("[command]")
    .argument("[rest...]")
    .action((unknown: string | undefined, _rest: string[], _options, command: Command) => {
      if (unknown === undefined) command.outputHelp();
      else throw new Error(`Unknown command: ${unknown}`);
    })
    .addHelpText(
      "after",
      `
  forge init <dir> [--name <name>] [--git-org <org>] [--force] [--no-ui-register]
  forge add-repo <repo-path> [--workbench <dir>] [--force]
  forge sync [<dir>] [--no-ui-register]
  forge ui [--help]
  forge doctor [<dir>] [--json]
  forge apply [<dir>] [--repo <path>...] [--focus <rel-path>...] [--days N] [--json]
  forge apply check [--repo <r>] [--domain <d> | --path <rel-path>...] [--json]
  forge apply status [--repo <r>] [--json]
  forge instance list [--json]
  forge instance contract [kind] [--json]
  forge instance show <kind> [id] [--json]  (ID optional only for engineering or security)
  forge instance contract tech_stack --json
  forge instance contract runs_cleanup --json
  forge instance contract engineering --json
  forge instance show engineering [default|<repo>] --json
    Use default for global rules or ./default for the repository named default.
  forge instance contract security --json
  forge instance show security [default|<repo>] --json
  forge instance show runs_cleanup default --json
  forge instance show tech_stack <repo> --json
  forge instance show review default --json
    Shows the configured review policy in value, with source pointing to workbench.yaml.
    List omits the review item when extensions.review is absent.
  forge instance run <stage-id>
  forge rt <list|status|changes|logs|query|metrics> [--json]
  forge verify [--task <task-id>] [--repo <repo>] [--cwd <checkout>] [--mode all] [--isolated] [--offline] [--replace]
  forge verify [--task <task-id>] [--repo <repo>] [--isolated] [--offline] --kind lint|test|build|hurl -- <command> [args...]
    A run with zero tests can pass when the command exits 0 and verification checks succeed.
  forge ledger waiver <create|list|revoke> [--help]
  forge ledger readiness <task-id> [--repo <repo>] [--json]`,
    );

  const skill = program.command("skill").description("Manage the global Codex Skill");
  skill
    .command("status")
    .description("Inspect global Codex Skill ownership and version")
    .option("--json", "Output JSON")
    .addHelpText(
      "after",
      "\nA completed inspection exits 0 even for status=conflict. Check status before installing.\nJSON includes status, path, tag, installedTag for a managed copy, and reason for a conflict.",
    )
    .action(async (options) => (await import("../skill/cli")).skillCommand("status", options));
  skill
    .command("install")
    .description("Install or update the global Codex Skill")
    .option("--force", "Rewrite a managed global Codex Skill")
    .option("--json", "Output JSON")
    .addHelpText(
      "after",
      "\nSuccessful JSON includes status (installed, unchanged, or updated), path, and tag.\nConflicts fail with a nonzero exit and preserve existing content, including with --force.",
    )
    .action(async (options) => (await import("../skill/cli")).skillCommand("install", options));

  registerWorkbenchCommands(program);
  registerApplyCommands(program);
  registerRuntimeCommands(program);
  registerToolCommands(program);
  registerLedgerCommands(program);
  registerUiCommands(program);
  registerRexCommands(program, {
    independentRelay: async (task, options) =>
      (await import("./ledger/rex-automation")).independentRelay(task, options),
    independentHandoff: async (task, to, note) =>
      (await import("./ledger/rex-automation")).independentHandoff(task, to, note),
  });
  program
    .command(auditRefreshWorkerCommand, { hidden: true })
    .description("Refresh eligible audit archives for the supplied tasks")
    .argument("<root>", "absolute workbench path")
    .argument("<deadline>", "deadline as Unix time in milliseconds")
    .argument("<tasks...>", "task IDs to refresh")
    .option("--background", "refresh independently with the background budget")
    .option("--session <id>", "require an explicit archive session")
    .action(
      async (
        root: string,
        deadline: string,
        tasks: string[],
        options: { background?: boolean; session?: string },
      ) => {
        const { runAuditRefreshWorker } = await import("../audit/archive/refresh-worker");
        runAuditRefreshWorker(root, deadline, tasks, options);
      },
    );
  for (const command of program.commands) {
    if (command.name() !== "ledger" && command.name() !== "waiver") continue;
    command.hook("preAction", async (_parent, action) => {
      if (!action.commands.length) await currentWorkbench();
    });
  }
  reportParseErrors(program, (error, command) => {
    const unknown = command.args[0];
    throw new Error(unknown === undefined ? error.message : `Unknown command: ${unknown}`);
  });
  installStandardParseErrors(program);
  return program;
}

export async function runForgeCli(argv = process.argv.slice(2)): Promise<void> {
  try {
    await createProgram().parseAsync(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CliParseFailure) await error.report();
    else if (!(error instanceof CommanderError && error.exitCode === 0)) throw error;
  }
}
