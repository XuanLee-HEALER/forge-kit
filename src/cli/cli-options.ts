import type { Command, CommanderError } from "commander";

export function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

// Parsing is synchronous even under parseAsync. Defer commands' custom error
// protocols until the root can await them without importing their handlers.
export class CliParseFailure extends Error {
  constructor(readonly report: () => void | Promise<void>) {
    super("CLI parse failure");
  }
}

const customParseErrors = new WeakSet<Command>();

export function reportParseErrors(
  command: Command,
  report: (error: CommanderError, command: Command) => void | Promise<void>,
) {
  customParseErrors.add(command);
  command.configureOutput({ outputError: () => {} });
  command.exitOverride((error) => {
    if (error.exitCode === 0) throw error;
    throw new CliParseFailure(() => report(error, command));
  });
  return command;
}

/** Resolve the active workbench and reject pending migrations before command actions proceed. */
export async function currentWorkbench() {
  const { findWorkbenchRoot } = await import("../workbench/config");
  const { checkMigration } = await import("../workbench/managed-assets");
  const root = findWorkbenchRoot();
  checkMigration(root);
  return root;
}

export function legacyParseError(error: CommanderError, command: Command): Error {
  const flag = /'(--?[^' ]+)/.exec(error.message)?.[1];
  if (error.code === "commander.unknownOption" && flag) {
    const [name, inline] = flag.split("=", 2);
    if (inline !== undefined && command.options.some((option) => option.long === name && option.isBoolean()))
      return Error(`Option '${name}' does not take an argument`);
    return Error(`Unknown option '${name}'`);
  }
  if (error.code === "commander.optionMissingArgument" && flag)
    return Error(`Option '${flag} <value>' argument missing`);
  if (error.code === "commander.excessArguments" && !command.registeredArguments.length)
    return Error(`Unexpected argument '${command.args[0]}'. This command does not take positional arguments`);
  return Error(error.message);
}

export function installStandardParseErrors(command: Command): void {
  if (!customParseErrors.has(command))
    reportParseErrors(command, (error, cmd) => {
      throw legacyParseError(error, cmd);
    });
  for (const child of command.commands) installStandardParseErrors(child);
}

// Commander accepts a separate dash-prefixed argument as a required option's
// value. Legacy parseArgs commands require the equals form for such values.
export function preserveOptionValueSyntax(command: Command, helpAsFlag = false): Command {
  const parse = command.parseOptions.bind(command);
  command.parseOptions = (argv) => {
    if (command.commands.some((child) => child.name() === argv[0] || child.aliases().includes(argv[0])))
      return parse(argv);
    if (helpAsFlag && argv.some((token) => token === "--help" || token === "-h")) command.help();
    const boundary = argv.indexOf("--");
    const options = boundary < 0 ? argv : argv.slice(0, boundary);
    const requiredFlags = new Set(
      command.options.filter((option) => option.required).flatMap(({ short, long }) => [short, long]),
    );
    for (const [index, flag] of options.entries()) {
      const value = argv[index + 1];
      if (!requiredFlags.has(flag) || !value || value.length === 1 || !value.startsWith("-")) continue;
      command.error(
        `Option '${flag}' argument is ambiguous.
Did you forget to specify the option argument for '${flag}'?
To specify an option argument starting with a dash use '${flag}=-XYZ'.`,
        { code: "forge.ambiguousOption" },
      );
    }
    return parse(argv);
  };
  return command;
}

// Keep commands with a legacy positional prefix from interpreting that prefix
// as flags. Commander still validates argument counts and binds each operand.
export function preserveLeadingOperands(command: Command, count: number, leadingSwitch?: string): Command {
  const parse = command.parseOptions.bind(command);
  command.parseOptions = (argv) => {
    let start = 0;
    if (leadingSwitch) while (argv[start] === leadingSwitch) start++;
    const prefix = argv.slice(start, start + count);
    if (prefix.some((token) => token === "--help" || token === "-h")) command.help();
    const parsed = parse([...argv.slice(0, start), ...argv.slice(start + count)]);
    return { operands: [...prefix, ...parsed.operands], unknown: parsed.unknown };
  };
  return command;
}
