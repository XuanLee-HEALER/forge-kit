import type { Command, CommanderError } from "commander";
import { collectOption, reportParseErrors } from "../cli-base/cli-options";
import type { RuntimeCommand, RuntimeCliOptions } from "./options";

const runtimeUsage = `Usage: forge rt <primitive> [options] [--json]
  list
  status [--env <env>] [--service <service>]
  changes [--repo <repo>] [--from-sha <sha>] [--to-ref <ref>] [--limit N]
          [--live --env <env> [--service <service>]] [--with-adapter]
  logs [--env <env>] [--service <service>] [--from <iso|unix>] [--to <iso|unix>]
       [--minutes N] [--level <level>] [--trace <id>] [--grep <text>] [--limit N]
       [--param <key=value>]...
  query [--env <env>] [--target <target>] [--expr <expression>] [--param <key=value>]... [--limit N]
  metrics [--env <env>] [--service <service>] [--metric <metric>] [--from <iso|unix>]
          [--to <iso|unix>] [--minutes N]

Configure an adapter in .workbench/workbench.yaml, for example:
  extensions:
    actions:
      read-logs:
        purpose: observe
        cwd: .
        argv: ["bun", ".workbench/actions/read-logs.ts"]
    runtime:
      logs:
        action: read-logs
        read_only_guarantee: ro-rbac
        timeout_ms: 15000
        max_bytes: 32768
        max_lines: 200

Supply your adapter at the given path. The configured argv runs directly in cwd.
The adapter, its endpoint and its credentials determine physical read-only access.
Guarantees: ro-credential, ro-rbac, ro-endpoint, fixed-ro-subcommand, unverified
(default). Inspect effective bindings and write-risk warnings with rt list and doctor.
Timeout, byte and line limits default to the values shown; hard caps are 60000 ms,
131072 bytes and 1000 lines. Stdout and stderr share the capture budget.

Adapter inputs are environment variables with the FORGE_RT_ prefix:
  PRIMITIVE, ENV, SERVICE, TARGET, LEVEL, TRACE, GREP, METRIC, EXPR, LIMIT,
  FROM_UNIX, TO_UNIX, FROM_ISO, TO_ISO, PARAMS_JSON, TIMEOUT_MS, MAX_BYTES, MAX_LINES.
For logs and query, repeated --param key=value entries form one PARAMS_JSON
object. A later duplicate wins.
Return JSON on stdout for structured data or text for output. Stderr supplies
diagnostics. Exit 0 for success; a nonzero adapter exit makes the CLI fail.
The envelope reports redacted results, timeout and truncation.

Logs and metrics default to the last 15 minutes. --minutes accepts 1..1440.
An end alone looks back; a start alone ends now, or advances by explicit minutes.
Supply ISO timestamps with timezones or integer Unix seconds. --limit accepts 1..500
(default 100). changes reads local Git and ledger evidence; --live queries status
for data.git_sha and --with-adapter requests a supplemental changes observation.`;

const fields = {
  list: [],
  status: ["env", "service"],
  changes: ["repo", "from-sha", "to-ref", "limit", "env", "service"],
  logs: ["env", "service", "from", "to", "minutes", "level", "trace", "grep", "param", "limit"],
  query: ["env", "target", "expr", "param", "limit"],
  metrics: ["env", "service", "metric", "from", "to", "minutes"],
} as const;

function missingValue(name: string): string {
  return `--${name} requires a value. Use --${name}=value for values starting with a dash.`;
}

function parameterWarning(error: CommanderError, command: Command): string {
  if (error.code === "commander.optionMissingArgument") {
    const name = /'--([a-z-]+)/.exec(error.message)?.[1];
    if (name) return missingValue(name);
  }
  if (error.code === "commander.unknownOption") {
    const name = /'--([a-z-]+)=/.exec(error.message)?.[1];
    if (name && command.options.some((option) => option.long === "--" + name && !option.required))
      return `--${name} does not take a value.`;
    return "Unknown option for this primitive. See forge rt --help.";
  }
  return "Unexpected argument. See forge rt --help.";
}

const unknownPrimitive = "Unknown runtime primitive. See forge rt --help.";

export function registerRuntimeCommands(program: Command) {
  const runtime = program
    .command("rt")
    .description("Inspect configured runtime observations")
    .enablePositionalOptions()
    .option("--json", "Print JSON")
    .argument("[unknown...]")
    .addHelpText("before", runtimeUsage + "\n")
    .action(async (unknown: string[], values: RuntimeCliOptions, command: Command) => {
      if (!unknown.length && !values.json) {
        const { RUNTIME_ANCESTOR } = await import("./adapter-process");
        if (process.env[RUNTIME_ANCESTOR] !== "1") return command.outputHelp();
      }
      const { reportRuntimeParameterError } = await import("./cli");
      reportRuntimeParameterError(null, unknownPrimitive, Boolean(values.json));
    });
  reportParseErrors(runtime, async (_error, command) => {
    const { reportRuntimeParameterError } = await import("./cli");
    reportRuntimeParameterError(
      null,
      unknownPrimitive,
      Boolean(command.opts().json) || command.args.includes("--json"),
    );
  });

  for (const primitive of Object.keys(fields) as RuntimeCommand[]) {
    let rawOptions: string[] = [];
    function missingOption() {
      return rawOptions.find((token, index) => {
        const field = fields[primitive].find((field) => token === "--" + field);
        const next = rawOptions[index + 1];
        return (
          field && next?.startsWith("-") && !((field === "from" || field === "to") && /^-\d+$/.test(next))
        );
      });
    }
    const child = runtime.command(primitive);
    if (primitive === "logs") child.usage("[options] [--param <key=value>]...");
    const parseOptions = child.parseOptions.bind(child);
    child.parseOptions = (argv) => {
      rawOptions = argv;
      return parseOptions(argv);
    };
    child
      .description(`Observe runtime ${primitive}`)
      .option("--json", "Print JSON")
      .addHelpText("after", "\n" + runtimeUsage)
      .action(async (values: RuntimeCliOptions) => {
        const { runRuntimeCli, reportRuntimeParameterError } = await import("./cli");
        if (runtime.opts().json) return reportRuntimeParameterError(null, unknownPrimitive, true);
        const invalid = missingOption();
        if (invalid !== undefined)
          return reportRuntimeParameterError(
            primitive,
            missingValue(invalid.slice(2)),
            rawOptions.includes("--json"),
          );
        if (rawOptions.includes("--"))
          return reportRuntimeParameterError(
            primitive,
            "Unexpected argument. See forge rt --help.",
            rawOptions.includes("--json"),
          );
        await runRuntimeCli(primitive, values);
      });
    for (const field of fields[primitive]) {
      if (field === "param") child.option("--param <key=value>", "Set an adapter parameter", collectOption);
      else child.option(`--${field} <value>`, `Set ${field}`);
    }
    if (primitive === "changes")
      child
        .option("--live", "Observe the live revision")
        .option("--with-adapter", "Request a supplemental observation");
    reportParseErrors(child, async (error, command) => {
      const { reportRuntimeParameterError } = await import("./cli");
      if (runtime.opts().json) return reportRuntimeParameterError(null, unknownPrimitive, true);
      const invalid = missingOption();
      reportRuntimeParameterError(
        primitive,
        invalid ? missingValue(invalid.slice(2)) : parameterWarning(error, command),
        rawOptions.includes("--json"),
      );
    });
  }
}
