import type { Command } from "commander";
import {
  collectOption,
  legacyParseError,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../cli-base/cli-options";

const applyUsage = `forge apply [<dir>] [--repo <path>...] [--focus <rel-path>...] [--days N] [--json]
forge apply check [--repo <r>] [--domain <d> | --path <rel-path>...] [--json]
forge apply status [--repo <r>] [--json]`;

const probes = ["check", "status"] as const;

interface ProbeOptions {
  repo?: string[];
  domain?: string[];
  path?: string[];
  json?: boolean;
}

/**
 * Attach offline scanning and saved-map commands to the supplied CLI tree.
 * Resolve the workbench and load scan or card logic when the selected action runs.
 */
export function registerApplyCommands(program: Command) {
  const apply = program
    .command("apply [dir]")
    .description("Scan repositories or inspect saved repository maps")
    .option("--repo <path>", "Select a repository", collectOption)
    .option("--focus <rel-path>", "Select a path within a repository", collectOption)
    .option("--days <N>", "Set the scan window in days (default: 90)", collectOption)
    .option("--json", "Print JSON")
    .addHelpText("after", "\n" + applyUsage)
    .action(
      async (
        target: string | undefined,
        options: { repo?: string[]; focus?: string[]; days?: string[]; json?: boolean },
      ) => {
        const daysArg = options.days?.[0] ?? "90";
        const days = Number(daysArg);
        if (
          (options.days?.length ?? 0) > 1 ||
          !/^\d+$/.test(daysArg) ||
          !Number.isSafeInteger(days) ||
          days <= 0
        )
          throw new Error("--days must be a positive integer.");
        const { findWorkbenchRoot } = await import("../workbench/config");
        const { formatApplyScan, scanApply } = await import("./scan");
        const output = scanApply(findWorkbenchRoot(target, target !== undefined), {
          repos: options.repo ?? [],
          focus: options.focus ?? [],
          days,
        });
        console.log(options.json ? JSON.stringify(output, null, 2) : formatApplyScan(output));
      },
    );

  preserveOptionValueSyntax(apply, true);
  const parseOptions = apply.parseOptions.bind(apply);
  apply.parseOptions = (argv) => {
    const leadingProbe = probes.some((mode) => mode === argv[0]);
    // Only an initial probe name dispatches a subcommand. The same spelling
    // in a scan's directory slot is an ordinary relative path.
    apply.enablePositionalOptions(leadingProbe);
    const parsed = parseOptions(argv);
    const [target] = parsed.operands;
    if (!leadingProbe && probes.some((mode) => mode === target)) parsed.operands[0] = "./" + target;
    return parsed;
  };
  reportParseErrors(apply, (error, command) => {
    if (error.code === "commander.excessArguments") throw new Error(applyUsage);
    throw legacyParseError(error, command);
  });

  for (const mode of probes) {
    const probe = apply
      .command(mode)
      .description(mode === "check" ? "Check a repository map" : "Show repository map status")
      .option("--repo <repo>", "Select a repository", collectOption)
      .option(
        "--domain <domain>",
        "Select a domain (check only, mutually exclusive with --path)",
        collectOption,
      )
      .option("--path <rel-path>", "Select a path (check only)", collectOption)
      .option("--json", "Print JSON")
      .action(async (options: ProbeOptions) => {
        if ((options.repo?.length ?? 0) > 1) throw new Error("--repo may only be supplied once for " + mode);
        if (mode === "status" && (options.domain || options.path))
          throw new Error("--domain and --path apply only to check.");
        if ((options.domain?.length ?? 0) > 1) throw new Error("--domain may only be supplied once.");
        if (options.domain && options.path) throw new Error("Use either --domain or --path.");
        const { findWorkbenchRoot } = await import("../workbench/config");
        const { runApplyProbe, formatApplyProbe } = await import("./probe");
        const output = runApplyProbe(findWorkbenchRoot(), mode, {
          repo: options.repo?.[0],
          domain: options.domain?.[0],
          paths: options.path ?? [],
        });
        console.log(options.json ? JSON.stringify(output, null, 2) : formatApplyProbe(output));
        if (output.errors.length) process.exitCode = 1;
      });
    preserveOptionValueSyntax(probe, true);
  }
}
