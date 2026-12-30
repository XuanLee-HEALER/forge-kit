import type { Command } from "commander";
import { redactArguments, redactSecrets } from "../shared/redact";
import {
  currentWorkbench,
  legacyParseError,
  preserveLeadingOperands,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../cli-base/cli-options";

const uiRegistrationHelp = `
A successful command normally registers the workbench for Forge UI.
Skip registration with --no-ui-register or FORGE_UI_DISABLE_REGISTRY=1.
In CI or tests (BUN_ENV=test, NODE_ENV=test, or bun test), registration requires
an explicit FORGE_UI_REGISTRY file path. That path selects the registry to use.
A registration failure only warns on stderr and leaves the command's exit code unchanged.
Use forge ui list to check the registry and forge ui register <dir> to register manually.
`;

const instanceUsage =
  "Expected forge instance list, contract [kind], show <kind> <id>, or run <stage-id>; check IDs with forge instance list and extension contracts with forge instance contract";

/** Mask command argument pairs and free text before emitting a harness declaration. */
function publicHarness(item: import("../workbench/instance-harnesses").HarnessItem) {
  return JSON.parse(
    JSON.stringify(item, (key, value) => {
      if (["setup", "stage", "teardown"].includes(key) && Array.isArray(value)) return redactArguments(value);
      return typeof value === "string" ? redactSecrets(value) : value;
    }),
  ) as typeof item;
}

/**
 * Return resolved instance items in CLI listing order, omitting absent optional settings.
 * Configuration errors propagate to the command action.
 */
function instanceItems(c: ReturnType<typeof import("../workbench/instance").resolveInstance>) {
  return [
    c.verification,
    c.delivery,
    ...(c.review ? [c.review] : []),
    ...(c.prTemplate ? [c.prTemplate] : []),
    ...(c.commitPolicy ? [c.commitPolicy] : []),
    c.runsCleanup,
    ...c.techStack.values(),
    ...[...c.harnesses.values()].map(publicHarness),
    ...(c.engineering.configured ? [c.engineering.default, ...c.engineering.repos.values()] : []),
    ...(c.security.configured ? [c.security.default, ...c.security.repos.values()] : []),
    ...c.actions.values(),
    ...c.stages.values(),
    ...c.skills.values(),
  ];
}

async function rejectInstanceOperation() {
  const { resolveInstance } = await import("../workbench/instance");
  resolveInstance(await currentWorkbench());
  throw new Error(instanceUsage);
}

/**
 * Register instance inspection and stage execution. The contract command works without
 * a workbench, while effective settings and stage actions require a resolved instance.
 */
function registerInstanceCommands(program: Command) {
  const instance = program
    .command("instance")
    .description("Inspect workbench instance settings and run stages")
    .enablePositionalOptions()
    .usage("[options] [command]")
    .option("--json", "Print JSON")
    .argument("[command]")
    .addHelpText(
      "after",
      "\n  forge instance show engineering [default|<repo>] --json\n    Engineering and security allow omission of the show ID. Use ./default for a repo named default.\n  forge instance show security [default|<repo>] --json",
    )
    .action(rejectInstanceOperation);

  const contract = instance
    .command("contract [kind]")
    .description("Show the extension contracts")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      "\n  forge instance contract tech_stack --json\n  forge instance contract runs_cleanup --json\n  forge instance contract engineering --json\n  forge instance contract security --json",
    )
    .action(async (kind: string | undefined, options: { json?: boolean }) => {
      const { printInstanceContracts } = await import("../workbench/instance-contracts");
      printInstanceContracts(kind, Boolean(options.json || instance.opts().json));
    });
  reportParseErrors(contract, () => {
    throw new Error("Usage: forge instance contract [kind] [--json]");
  });

  const list = instance
    .command("list")
    .description("List effective instance settings")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      `
Engineering entries (when configured): the global default entry first, then explicitly configured repositories.
If a configured repository is named default, both entries share id and source.
Query the first with forge instance show engineering default --json
and the later repository entry with forge instance show engineering ./default --json.
Security entries follow the same order and selectors when configured.
Query the global entry with forge instance show security default --json
and a repository named default with forge instance show security ./default --json.`,
    )
    .action(async () => {
      const root = await currentWorkbench();
      const { listInstanceInstalledSkills } = await import("../assets/skills");
      const { resolveInstance } = await import("../workbench/instance");
      console.log(
        JSON.stringify(
          [...instanceItems(resolveInstance(root)), ...listInstanceInstalledSkills(root)],
          null,
          2,
        ),
      );
    });
  const show = instance
    .command("show <kind> [id]")
    .description("Show an effective setting and its source")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      `
  forge instance show review default --json
    Shows the configured review policy in value, with source pointing to workbench.yaml.
    List omits the review item when extensions.review is absent.

  forge instance show tech_stack <repo> --json
    Shows the effective technology stack rules for a repository. Use . for the root repository.

  forge instance show runs_cleanup default --json (ID optional)
    Shows effective runs cleanup thresholds, glob rules, active cache retention, triggers, and repository overrides.

  forge instance show engineering [default|<repo>] --json
    Shows effective engineering invariants and preferences, including disabled preferences.
    Engineering and security allow omission of the ID (defaults to default).
    Use . for the root repository and ./default for a repository named default.
    In list, the global default entry comes first and the same-ID repository entry later; both share source.

  forge instance show security [default|<repo>] --json
    Shows the effective security boundary and mode with repository field overrides.

  forge instance show harnesses [repo] --json
    Shows declared shared verification harnesses, optionally filtered by registered repository.`,
    )
    .action(async (kind: string, id: string | undefined) => {
      const root = await currentWorkbench();
      const { resolveInstance } = await import("../workbench/instance");
      const c = resolveInstance(root);
      if (kind === "harnesses") {
        const { selectHarnesses } = await import("../workbench/instance-harnesses");
        console.log(
          JSON.stringify(selectHarnesses(root, c.harnesses, c.repos, id).map(publicHarness), null, 2),
        );
        return;
      }
      if (kind === "engineering") {
        const { selectEngineering } = await import("../workbench/instance-engineering");
        console.log(JSON.stringify(selectEngineering(root, c.engineering, c.repos, id), null, 2));
        return;
      }
      if (kind === "security") {
        const { selectSecurity } = await import("../workbench/instance-security");
        console.log(JSON.stringify(selectSecurity(root, c.security, c.repos, id), null, 2));
        return;
      }
      if (kind === "runs_cleanup") id ??= "default";
      if (id === undefined) throw new Error(instanceUsage);
      const items = instanceItems(c);
      const { instanceInstalledSkill } = await import("../assets/skills");
      if (kind === "tech_stack") {
        const { canonicalRepoPath } = await import("../workbench/config");
        id = canonicalRepoPath(root, id);
      }
      const found =
        items.find((i) => i.kind === kind && i.id === id) ??
        (kind === "skill" ? instanceInstalledSkill(root, id) : undefined);
      if (!found && kind === "tech_stack")
        throw new Error(
          `No tech_stack rules configured for repository "${id}"; see forge instance contract tech_stack`,
        );
      if (!found) throw new Error(instanceUsage);
      console.log(JSON.stringify(found, null, 2));
    });
  const run = instance
    .command("run <stage-id>")
    .description("Run a configured stage")
    .option("--json", "Accepted for compatibility")
    .action(async (stage: string) => {
      const root = await currentWorkbench();
      const { runInstanceStage } = await import("../verify/execution/instance-stage-runner");
      process.exitCode = runInstanceStage(root, stage);
    });
  for (const cmd of [instance, list, show, run]) {
    reportParseErrors(cmd, rejectInstanceOperation);
  }
}

/**
 * Register workbench installation, repository registration, diagnostics and instance commands.
 * Defer installation and inspection modules until their actions execute.
 */
export function registerWorkbenchCommands(program: Command) {
  const init = program
    .command("init <dir>")
    .description("Initialize a workbench")
    .usage("<dir> [options]")
    .option("--name <name>", "Set the workbench name")
    .option("--git-org <org>", "Set the Git organization")
    .option("--force", "Overwrite existing unmanaged files")
    .option("--no-ui-register", "Skip automatic Forge UI registration")
    .addHelpText("after", uiRegistrationHelp)
    .action(
      async (
        targetDir: string,
        options: { name?: string; gitOrg?: string; force?: boolean; uiRegister?: boolean },
      ) => {
        if (!targetDir) throw new Error("Usage: forge init <dir>");
        const { initWorkbench } = await import("../workbench-ops/install");
        const { diagnoseCodexHooksTrust } = await import("../workbench-ops/doctor-hooks-trust");
        const res = initWorkbench({ targetDir, ...options, force: Boolean(options.force) });
        console.log(JSON.stringify({ ...res, hooks_trust: diagnoseCodexHooksTrust(res.root) }, null, 2));
      },
    );
  const addRepo = program
    .command("add-repo <repo-path>")
    .description("Add a repository to a workbench")
    .usage("<repo-path> [options]")
    .option("--workbench <dir>", "Select the workbench directory")
    .option("--force", "Overwrite an existing repository card")
    .action(async (repoPath: string, options: { workbench?: string; force?: boolean }) => {
      if (!repoPath) throw new Error("Usage: forge add-repo <repo-path>");
      const { addRepo } = await import("../workbench-ops/repos");
      console.log(
        JSON.stringify(
          addRepo({ repoPath, workbenchDir: options.workbench, force: Boolean(options.force) }),
          null,
          2,
        ),
      );
    });
  for (const [command, usage] of [
    [init, "Usage: forge init <dir>"],
    [addRepo, "Usage: forge add-repo <repo-path>"],
  ] as const) {
    preserveOptionValueSyntax(command, true);
    preserveLeadingOperands(command, 1, command === init ? "--no-ui-register" : undefined);
    reportParseErrors(command, (error, cmd) => {
      if (error.code === "commander.missingArgument") throw new Error(usage);
      if (error.code === "commander.excessArguments")
        throw new Error(
          `Unexpected argument '${cmd.args[1]}'. This command does not take positional arguments`,
        );
      throw legacyParseError(error, cmd);
    });
  }
  const sync = program
    .command("sync [dir]")
    .description("Synchronize managed workbench assets")
    .option("--no-ui-register", "Skip automatic Forge UI registration")
    .addHelpText("after", uiRegistrationHelp)
    .allowExcessArguments()
    .allowUnknownOption()
    .action(async (targetDir: string | undefined, options: { uiRegister?: boolean }) => {
      const { syncWorkbench } = await import("../workbench-ops/install");
      console.log(JSON.stringify(syncWorkbench({ targetDir, uiRegister: options.uiRegister }), null, 2));
    });
  preserveLeadingOperands(sync, 1, "--no-ui-register");
  let hasLeadingDirectory = false;
  const doctor = program
    .command("doctor [dir]")
    .description("Check the workbench installation and configuration")
    .option("--json", "Print JSON")
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (targetDir: string | undefined, options: { json?: boolean }) => {
      const { doctorWorkbench } = await import("../workbench-ops/doctor");
      const { diagnoseCodexHooksTrust } = await import("../workbench-ops/doctor-hooks-trust");
      const res = doctorWorkbench(hasLeadingDirectory ? targetDir : undefined);
      const trust = diagnoseCodexHooksTrust(res.root);
      if (options.json) {
        console.log(
          JSON.stringify(
            { ...res, hooks_trust: trust },
            (_key, value) => (typeof value === "string" ? redactSecrets(value) : value),
            2,
          ),
        );
      } else {
        console.log(redactSecrets(`forge doctor (${res.root}): ${res.ok ? "OK" : "FAILED"}`));
        for (const issue of res.issues)
          console.log(redactSecrets(`  [${issue.level.toUpperCase()}] (${issue.check}) ${issue.message}`));
        if (res.issues.length === 0) console.log("  All checks passed.");
        console.log("  verification_hygiene:");
        for (const warning of res.verification_hygiene)
          console.log(
            redactSecrets(
              `  [WARN] (${warning.code}, ${warning.repo}${warning.stage ? ":" + warning.stage : ""}) ${warning.reason} ${warning.suggestion}`,
            ),
          );
        for (const hint of res.extension_hints)
          console.log(
            redactSecrets(`  [HINT] (${hint.extension}, ${hint.scope}) ${hint.why} · ${hint.contract_cmd}`),
          );
        console.log(redactSecrets(`  [INFO] (rex) ${res.rex.reason}`));
        if (trust.hint) {
          console.log(
            redactSecrets(
              `  [HINT] (hooks-trust) Codex hooks in ${trust.hooksPath} have ${trust.trustedCount}/${trust.totalCount} trusted handler(s) in ~/.codex/config.toml. ${trust.hint}`,
            ),
          );
        }
      }
      if (!res.ok) process.exitCode = 1;
    });
  const parseDoctorOptions = doctor.parseOptions.bind(doctor);
  doctor.parseOptions = (argv) => {
    // Doctor has always used only its leading operand as a directory and
    // recognized the literal JSON switch anywhere in its arguments.
    hasLeadingDirectory = Boolean(argv[0] && !argv[0].startsWith("-"));
    const parsed = parseDoctorOptions(argv);
    if (argv.includes("--json")) doctor.setOptionValueWithSource("json", true, "cli");
    return parsed;
  };
  registerInstanceCommands(program);
}
