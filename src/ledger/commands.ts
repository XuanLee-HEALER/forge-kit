import { existsSync } from "node:fs";
import type { Command } from "commander";
import {
  collectOption,
  currentWorkbench,
  legacyParseError,
  preserveLeadingOperands,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../cli/cli-options";
import {
  assumptionsHelp,
  commandHelp,
  ledgerUsage,
  reviewRecordUsage,
  runbookUsage,
  waiverUsage,
} from "./command-help";
import { fastTrackCommands, fastTrackHelp } from "./commands-fast-track";
import type { Ledger } from "./store";

async function withLedger<T>(handle: (ledger: Ledger) => T | Promise<T>, readonly = false) {
  const { findWorkbenchRoot } = await import("../workbench/config");
  const { Ledger } = await import("./store");
  const ledger = new Ledger(findWorkbenchRoot(), { readonly });
  try {
    return await handle(ledger);
  } finally {
    ledger.closeDb();
  }
}

async function ledgerExists() {
  const { findWorkbenchRoot } = await import("../workbench/config");
  const { ledgerDbPath } = await import("./types");
  return existsSync(ledgerDbPath(findWorkbenchRoot()));
}

function requireId(id: string | undefined, message = "Expected release command and ID") {
  if (!id) throw new Error(message);
  return id;
}

function printReleaseResult(result: unknown) {
  console.log(JSON.stringify(result, null, 2));
  if (result && typeof result === "object" && "ok" in result && !result.ok) process.exitCode = 1;
}

// Retain the existing rejection messages for positional counts and commands with
// specific usage errors, including on workbenches blocked by a pending migration.
function parserErrors(
  command: Command,
  settings: {
    excessMessage?: string;
    releaseRequiresVerified?: boolean;
    ledgerRequired?: boolean;
    checkEnvelope?: boolean;
  } = {},
) {
  return reportParseErrors(preserveOptionValueSyntax(command, true), async (error) => {
    await currentWorkbench();
    if (command.name() === "ledger" && command.args[0])
      throw new Error("Unknown ledger command: " + command.args[0]);
    if (settings.ledgerRequired && !(await ledgerExists()))
      throw new Error("No task ledger in this workbench");
    const verified = settings.releaseRequiresVerified;
    if (verified !== undefined && command.args.length) {
      await withLedger(async (db) => {
        const { checkReleaseArguments } = await import("./release");
        checkReleaseArguments(db, requireId(command.args[0]), verified);
      });
    }
    if (settings.checkEnvelope) {
      await withLedger(async (db) => {
        const { envelope } = await import("./fast-track");
        // For early option errors Commander has populated the parent arguments only.
        envelope(db, requireId(command.args[0] ?? command.parent?.args[1], "Expected task or envelope ID"));
      });
    }
    if (error.code === "commander.excessArguments") {
      if (settings.excessMessage) throw new Error(settings.excessMessage);
      if (command.registeredArguments.length) {
        const extra = command.args[command.registeredArguments.length];
        throw new Error(`Unexpected argument '${extra}'. This command does not take positional arguments`);
      }
    }
    throw legacyParseError(error, command);
  });
}

function leaf(parent: Command, name: string, description: string, excessMessage?: string) {
  return parserErrors(parent.command(name).description(description).allowExcessArguments(false), {
    excessMessage,
  });
}

function taskLeaf(ledger: Command, name: string, description: string) {
  return preserveLeadingOperands(leaf(ledger, name + " [task_id]", description), 1);
}

function releaseLeaf(release: Command, name: string, description: string, releaseRequiresVerified: boolean) {
  const command = release
    .command(name + " [release_id]")
    .description(description)
    .allowExcessArguments(false);
  return preserveLeadingOperands(parserErrors(command, { releaseRequiresVerified }), 1);
}

function registerTaskCommands(ledger: Command) {
  leaf(ledger, "open", "Open a task ledger")
    .usage(
      "--id <id> --title <text> [--session-id <id>] [--endpoint <endpoint>] [--depth <targeted|full>] [--repo <repo> --branch <branch> [--worktree <path>] [--base <sha>] [--head <sha>]] [--actor <name>]",
    )
    .option("--session-id <id>")
    .option("--id <id>")
    .option("--title <text>")
    .option("--endpoint <ep>")
    .option("--depth <depth>", undefined, "full")
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--worktree <path>")
    .option("--base <sha>")
    .option("--head <sha>")
    .option("--actor <name>", undefined, "agent")
    .action((options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.open(db, options);
      }),
    );

  taskLeaf(ledger, "attach", "Attach a repository and branch")
    .usage(
      "<task_id> --repo <repo> --branch <branch> [--base <sha>] [--head <sha>] [--worktree <path>] [--actor <name>]",
    )
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--worktree <path>")
    .option("--base <sha>")
    .option("--head <sha>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.attach(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "detach", "Detach a repository and branch")
    .usage("<task_id> --repo <repo> --branch <branch> [--reason <text>] [--actor <name>]")
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--reason <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.detach(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "reopen", "Reopen a task ledger")
    .usage(
      "<task_id> [--session-id <id>] [--endpoint <endpoint>] [--depth <targeted|full>] [--reason <text>] [--actor <name>]",
    )
    .option("--session-id <id>")
    .option("--endpoint <ep>")
    .option("--depth <depth>")
    .option("--reason <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.reopen(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "set-endpoint", "Update the delivery endpoint")
    .usage("<task_id> --endpoint <endpoint> [--reason <text>] [--actor <name>]")
    .option("--endpoint <ep>")
    .option("--reason <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands["set-endpoint"](db, taskId, options);
      }),
    );

  taskLeaf(ledger, "retarget", "Retarget task delivery")
    .usage(
      "<task_id> --endpoint <local|pr|fat|prod> --reason <text> [--depth <targeted|full>] [--session-id <id>] [--actor <name>]",
    )
    .option("--endpoint <ep>")
    .option("--depth <depth>")
    .option("--reason <text>")
    .option("--actor <name>")
    .option("--session-id <id>")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.retarget(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "freeze", "Freeze a task specification")
    .usage("<task_id> [--spec-dir <dir>] [--lock-tests <glob>]... [--actor <name>]")
    .addHelpText("after", "\n" + assumptionsHelp)
    .option("--spec-dir <dir>")
    .option("--lock-tests <glob>", "Repeat for each value", collectOption)
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.freeze(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "amend", "Amend a task specification")
    .usage("<task_id> --scope <requirement|invariant|tech_spec|test_spec> --reason <text> [--actor <name>]")
    .option("--scope <scope>")
    .option("--reason <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.amend(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "spec-status", "Show the task specification state")
    .usage("<task_id>")
    .allowExcessArguments()
    .allowUnknownOption()
    .action((taskId) =>
      withLedger(async (db) => {
        const { taskCommands } = await import("./cli-tasks");
        taskCommands["spec-status"](db, taskId);
      }),
    );
}

function registerEvidenceCommands(ledger: Command) {
  taskLeaf(ledger, "decide", "Record a decision")
    .usage("<task_id> --key <key> --summary <text> [--supersedes <seq>] [--actor <name>]")
    .option("--key <key>")
    .option("--summary <text>")
    .option("--supersedes <seq>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands.decide(db, taskId, options);
      }),
    );

  preserveLeadingOperands(leaf(ledger, "blocker [task_id] [open|close]", "Open or close a blocker"), 2)
    .usage("<task_id> <open|close> --id <id> --summary <text> [--actor <name>]")
    .option("--id <id>")
    .option("--summary <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, action, options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands.blocker(db, taskId, action, options);
      }),
    );

  leaf(ledger, "reviews [task_id]", "List independent review evidence", "Expected an existing task ID")
    .usage("<task_id>")
    .allowUnknownOption()
    .action((taskId) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands.reviews(db, taskId);
      }, true),
    );

  taskLeaf(ledger, "pr-sync", "Record the current pull request state")
    .usage("<task_id> --repo <repo> [--pr <number-or-url>] [--branch <branch>]")
    .option("--repo <repo>")
    .option("--pr <number-or-url>")
    .option("--branch <branch>")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands["pr-sync"](db, taskId, options);
      }),
    );

  taskLeaf(ledger, "review-record", "Register an independent review")
    .usage(reviewRecordUsage)
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--role <role>", "Required. One of business, quality, simplify or comments.")
    .option("--base <sha>")
    .option("--head <sha>")
    .option("--status <status>", "Required. One of pass, blocked or incomplete.")
    .option("--risk <L1|L2|L3>", "Required for blocked; omit for pass or incomplete. Case-insensitive.")
    .option("--report <file>")
    .option("--summary <text>", "Required. Must not be empty.")
    .option("--session-id <id>")
    .option("--model <name>")
    .option("--effort <level>")
    .addHelpText(
      "after",
      "\n" +
        "On a blocked L3, two or more blocked reviews since the last pass in this task, repo, branch and freeze return circuit_breaker.triggered, consecutive_blocked, latest_risk and guidance. Stop auto-patching and ask the operator to choose a fix or an rw- waiver.\n" +
        "To resolve a failed review, cite its #N or seq N in --summary and explain each fix and its verification in the report.",
    )
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands["review-record"](db, taskId, options);
      }),
    );

  taskLeaf(ledger, "record", "Record a manual attestation")
    .usage(
      "<task_id> --kind <kind> --summary <text> [--status <pass|fail|fallback|info>] [--repo <repo>] [--branch <branch>] [--sha <sha>] [--meta <json>]",
    )
    .option("--kind <kind>")
    .option("--status <status>", undefined, "info")
    .option("--summary <text>")
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--sha <sha>")
    .option("--meta <json>")
    .addHelpText("after", "\n" + commandHelp.record)
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands.record(db, taskId, options);
      }),
    );

  leaf(ledger, "exempt", "Register a branch exemption")
    .usage("--repo <repo> --branch <branch> --reason <text> [--sha <sha>] [--ttl-hours <hours>]")
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--reason <text>")
    .option("--sha <sha>")
    .option("--ttl-hours <hours>", undefined, "24")
    .action((options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands.exempt(db, options);
      }),
    );
}

function registerQueryCommands(ledger: Command) {
  leaf(ledger, "status", "Show task status")
    .usage("[--task <id> | --repo <repo> --branch <branch>] [--json]")
    .option("--task <id>")
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--json")
    .action((options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.status(db, options);
      }),
    );

  leaf(ledger, "query", "Search task ledgers")
    .usage(
      "[--q <fts>] [--repo <repo>] [--status <OPEN|HANDED_OFF|CLOSED|CANCELLED>] [--since <iso>] [--limit <count>] [--json]",
    )
    .option("--q <fts>")
    .option("--repo <repo>")
    .option("--status <status>")
    .option("--since <iso>")
    .option("--limit <count>", undefined, "50")
    .option("--json")
    .action((options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.query(db, options);
      }),
    );

  leaf(ledger, "verify", "Verify the event chain")
    .usage("[--task <id>] [--json]")
    .option("--task <id>")
    .option("--json")
    .action((options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.verify(db, options);
      }),
    );

  taskLeaf(ledger, "close", "Close and archive a task")
    .usage(
      "<task_id> [--summary <text>] [--session-id <id>] [--no-archive] [--force-incomplete --reason <text>] [--actor <name>]",
    )
    .option("--summary <text>")
    .option("--session-id <id>")
    .option("--no-archive", "Skip archiving")
    .option("--force-incomplete")
    .option("--reason <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.close(db, taskId, options);
      }),
    );

  leaf(ledger, "archive [task_id]", "Archive a task", "Expected one task ID")
    .usage("<task_id> [--session <id>] [--no-trace]")
    .option("--session <id>")
    .option("--no-trace")
    .addHelpText(
      "after",
      "\n" + "--no-trace replaces the archive with summaries only and removes its existing trace.",
    )
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.archive(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "cancel", "Cancel a task")
    .usage("<task_id> --reason <text> [--actor <name>]")
    .option("--reason <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.cancel(db, taskId, options);
      }),
    );

  leaf(ledger, "prune", "Prune expired ledger, run or audit data")
    .usage("(--before <days> | --runs-only | --audit-traces-only) [--apply]")
    .option("--before <days>")
    .option("--audit-traces-only")
    .option("--runs-only")
    .option("--apply")
    .action((options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.prune(db, options);
      }),
    );
}

function registerInspectionCommands(ledger: Command) {
  const readiness = ledger
    .command("readiness [task_id]")
    .description("Check attached HEADs and pre-delivery evidence")
    .usage("<task_id> [--repo <repo>] [--json]")
    .allowExcessArguments(false);
  parserErrors(readiness, {
    ledgerRequired: true,
    excessMessage: "Usage: forge ledger readiness <task_id> [--repo <repo>] [--json]",
  })
    .option("--repo <repo>")
    .option("--json")
    .addHelpText("after", "\n" + commandHelp.readiness)
    .action(async (taskId, options) => {
      if (!(await ledgerExists())) throw new Error("No task ledger in this workbench");
      await withLedger(async (db) => {
        const { readinessCli } = await import("./cli-readiness");
        readinessCli(db, taskId, options);
      }, true);
    });

  leaf(ledger, "stats", "Summarize task and audit activity")
    .usage("[--days <n>] [--json]")
    .option("--days <n>")
    .option("--json")
    .action((options) =>
      withLedger(async (db) => {
        const { statsCli } = await import("./stats");
        statsCli(db, options);
      }, true),
    );

  leaf(ledger, "tip [task_id]", "Print a task's ledger tip", "Expected an existing task ID")
    .usage("<task_id>")
    .allowUnknownOption()
    .action((taskId) =>
      withLedger(async (db) => {
        const { tipCli } = await import("./stats");
        tipCli(db, taskId);
      }, true),
    );

  leaf(ledger, "verify-tip [task_id@hash]", "Verify a ledger tip witness", "Expected <task_id>@<tip_hash>")
    .usage("<task_id>@<hash> | --task <id> --tip <hash>")
    .option("--task <id>")
    .option("--tip <hash>")
    .action((witness, options) =>
      withLedger(async (db) => {
        const { verifyTipCli } = await import("./stats");
        verifyTipCli(db, witness, options);
      }, true),
    );

  const cost = preserveOptionValueSyntax(ledger.command("cost [task_id]"), true)
    .allowExcessArguments(false)
    .description("Summarize recorded task costs")
    .usage("[<task_id>] [--days <n>] [--json]")
    .option("--days <n>")
    .option("--json")
    .action(async (taskId, options) => {
      const { findWorkbenchRoot } = await import("../workbench/config");
      const { costCli } = await import("../audit/cost");
      costCli(findWorkbenchRoot(), taskId, options);
    });
  reportParseErrors(cost, async (error) => {
    await currentWorkbench();
    throw new Error(
      error.code === "commander.excessArguments"
        ? "Expected at most one task ID"
        : "Expected ledger cost [task] [--days N] [--json]",
    );
  });
}

function registerHandoffCommands(ledger: Command) {
  taskLeaf(ledger, "handoff", "Hand off a verified task for release")
    .usage("<task_id> [--session-id <id>] [--sql <host>:<path>]... [--rollback <note>]")
    .option("--session-id <id>")
    .option("--sql <host:path>", "Repeat for each file", collectOption)
    .option("--rollback <note>")
    .addHelpText("after", "\n" + commandHelp.handoff)
    .action((taskId, options) =>
      withLedger(async (db) => {
        const id = requireId(taskId, "Expected task ID");
        const { handoff } = await import("./handoff");
        const { lifecycleSession } = await import("./session");
        const result = handoff(
          db,
          id,
          options.sql ?? [],
          options.rollback,
          undefined,
          lifecycleSession(options.sessionId),
        );
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  taskLeaf(ledger, "resume", "Resume a handed-off task")
    .usage("<task_id> [--reason <note>]")
    .option("--reason <note>")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { resume } = await import("./handoff");
        const result = resume(db, requireId(taskId, "Expected task ID"), options.reason);
        console.log(JSON.stringify(result, null, 2));
      }),
    );
}

function registerRunbookCommands(ledger: Command) {
  const runbook = parserErrors(
    ledger
      .command("runbook")
      .description("Manage runbooks")
      .argument("[operation]")
      .addHelpText("after", "\n" + runbookUsage)
      .allowExcessArguments()
      .action(async (operation) => {
        if (operation !== undefined) {
          await currentWorkbench();
          throw new Error("Unknown forge ledger runbook subcommand: " + operation);
        }
        runbook.outputHelp();
      }),
  );

  leaf(runbook, "create", "Create an ordinary or exact runbook")
    .usage(`--title <text> [--id <rb-id>] [--task <id>]... <actions>
       forge ledger runbook create --exact --task <id> --title <text> [--id <rb-id>] <actions>`)
    .option("--id <rb-id>")
    .option("--task <task_id>", "Repeat for each linked task", collectOption)
    .option("--title <text>")
    .option("--tag <repo:tag:sha>", "Repeat for each tag", collectOption)
    .option("--pr <repo:number>", "Repeat for each PR", collectOption)
    .option("--sql <host:path>", "Repeat for each file", collectOption)
    .option("--kubectl <command>", "Repeat for each command", collectOption)
    .option("--exact")
    .option("--stage <id>", "Repeat in configured order", collectOption)
    .option("--push <repo:branch>", "Repeat for each attachment", collectOption)
    .addHelpText("after", "\n" + runbookUsage)
    .action((options) =>
      withLedger(async (db) => {
        const { createRunbookCli } = await import("./cli-runbook");
        createRunbookCli(db, options);
      }),
    );

  leaf(runbook, "show [runbook_id]", "Show a runbook and its actions")
    .usage("<runbook_id>")
    .allowExcessArguments()
    .allowUnknownOption()
    .action((id) =>
      withLedger(async (db) => {
        const { showRunbookCli } = await import("./cli-runbook");
        showRunbookCli(db, id);
      }),
    );

  leaf(runbook, "list", "List runbooks")
    .usage("[--status <PENDING|APPROVED|COMPLETED|REVOKED>]")
    .option("--status <status>")
    .action((options) =>
      withLedger(async (db) => {
        const { listRunbooksCli } = await import("./cli-runbook");
        listRunbooksCli(db, options);
      }),
    );

  leaf(runbook, "complete [runbook_id]", "Complete a runbook")
    .usage("<runbook_id>")
    .allowExcessArguments()
    .allowUnknownOption()
    .action((id) =>
      withLedger(async (db) => {
        const { completeRunbookCli } = await import("./cli-runbook");
        completeRunbookCli(db, id);
      }),
    );

  leaf(runbook, "revoke [runbook_id]", "Revoke a runbook")
    .usage("<runbook_id>")
    .allowExcessArguments()
    .allowUnknownOption()
    .action((id) =>
      withLedger(async (db) => {
        const { revokeRunbookCli } = await import("./cli-runbook");
        revokeRunbookCli(db, id);
      }),
    );
}

function registerReleaseCommands(ledger: Command) {
  const release = parserErrors(
    ledger
      .command("release")
      .description("Manage release batches")
      .argument("[operation]")
      .addHelpText("after", "\n" + commandHelp.release)
      .allowExcessArguments()
      .action(async () => {
        await currentWorkbench();
        throw new Error("Expected release command and ID");
      }),
  );

  leaf(release, "create", "Create a release batch from task handoffs")
    .usage("--title <text> [--from-handoffs | --tasks <id,...> | --prs <repo#num,...>] [--order <repo,...>]")
    .option("--title <text>")
    .option("--from-handoffs")
    .option("--tasks <id,...>")
    .option("--prs <repo#num,...>")
    .option("--order <repo,...>")
    .addHelpText("after", "\n" + commandHelp.release)
    .action((options) =>
      withLedger(async (db) => {
        const { createRelease } = await import("./release");
        printReleaseResult(createRelease(db, options));
      }),
    );

  // A workbench without a ledger returns an empty list (and rejects a specific ID).
  const status = reportParseErrors(
    release
      .command("status [release_id]")
      .description("List or inspect releases")
      .usage("[<release_id>]")
      .allowExcessArguments(false)
      .allowUnknownOption(),
    async (error, command) => {
      await currentWorkbench();
      if (!(await ledgerExists())) throw new Error("Unknown release or invalid status arguments");
      if (error.code === "commander.excessArguments") throw new Error("Expected at most one release ID");
      throw legacyParseError(error, command);
    },
  );
  status.action(async (id) => {
    if (!(await ledgerExists())) {
      if (id !== undefined) throw new Error("Unknown release or invalid status arguments");
      console.log("[]");
      return;
    }
    await withLedger(async (db) => {
      const { releaseStatus } = await import("./release");
      printReleaseResult(releaseStatus(db, id));
    }, true);
  });

  releaseLeaf(release, "verify", "Check live PRs against their handoffs", false)
    .usage("<release_id>")
    .action((id) =>
      withLedger(async (db) => {
        const { verifyRelease } = await import("./release");
        printReleaseResult(verifyRelease(db, requireId(id)));
      }),
    );

  releaseLeaf(release, "runbook", "Register the actions for a verified release", true)
    .usage("<release_id> [--tag <repo>:<tag>:<sha>]... [--kubectl <command>]...")
    .option("--tag <repo:tag:sha>", "Repeat for each tag", collectOption)
    .option("--kubectl <command>", "Repeat for each command", collectOption)
    .addHelpText("after", "\n" + commandHelp.release)
    .action((id, options) =>
      withLedger(async (db) => {
        const { releaseRunbook } = await import("./release");
        printReleaseResult(releaseRunbook(db, requireId(id), options));
      }),
    );

  leaf(
    release,
    "observe [release_id]",
    "Record configured delivery observers' results",
    "Expected one release ID",
  )
    .usage("<release_id>")
    .allowUnknownOption()
    .action((id) =>
      withLedger(async (db) => {
        if (id === undefined) throw new Error("Expected one release ID");
        const { observeRelease } = await import("./release");
        printReleaseResult(observeRelease(db, id));
      }),
    );

  releaseLeaf(release, "complete", "Complete a release and close its tasks", true)
    .usage("<release_id> [--summary <text>]")
    .option("--summary <text>")
    .addHelpText("after", "\n" + commandHelp.release)
    .action((id, options) =>
      withLedger(async (db) => {
        const { completeRelease } = await import("./release");
        printReleaseResult(completeRelease(db, requireId(id), options.summary));
      }),
    );

  leaf(release, "cancel [release_id] [extra...]", "Cancel a DRAFT or VERIFIED release")
    .usage("<release_id>")
    .allowUnknownOption()
    .action((id, extra) =>
      withLedger(async (db) => {
        const { cancelRelease } = await import("./release");
        printReleaseResult(cancelRelease(db, requireId(id), extra));
      }),
    );
}

function registerFastTrackCommands(ledger: Command) {
  const fastTrack = parserErrors(
    ledger
      .command("fast-track")
      .description("Manage fast-track authorizations")
      .argument("[operation]")
      .argument("[id]")
      .addHelpText("after", "\n" + fastTrackHelp)
      .allowExcessArguments()
      .action(async (_operation, id) => {
        await currentWorkbench();
        requireId(id, "Expected task or envelope ID");
        throw new Error("Expected prepare, status or revoke; approval requires a human prompt");
      }),
  );
  const { prepare, status, revoke } = fastTrackCommands(fastTrack);
  preserveLeadingOperands(parserErrors(prepare), 1).action((id, options) =>
    withLedger(async (db) => {
      const { prepareFastTrack } = await import("./fast-track");
      console.log(JSON.stringify(prepareFastTrack(db, id, options), null, 2));
    }),
  );
  reportParseErrors(preserveOptionValueSyntax(status, true), async (error, command) => {
    await currentWorkbench();
    if (error.code === "commander.excessArguments") {
      if (!(await ledgerExists())) {
        console.log("[]");
        return;
      }
      throw new Error("Expected at most one envelope ID");
    }
    throw legacyParseError(error, command);
  }).action(async (id, options) => {
    if (!(await ledgerExists())) {
      console.log("[]");
      return;
    }
    await withLedger(async (db) => {
      const { fastTrackStatus } = await import("./fast-track");
      console.log(JSON.stringify(fastTrackStatus(db, id, options.task), null, 2));
    }, true);
  });
  preserveLeadingOperands(parserErrors(revoke, { checkEnvelope: true }), 1)
    .addHelpText("after", "\n" + fastTrackHelp)
    .action((id, options) =>
      withLedger(async (db) => {
        const { revokeFastTrack } = await import("./fast-track");
        console.log(JSON.stringify(revokeFastTrack(db, id, options.reason), null, 2));
      }),
    );
}

function registerWaiverCommands(parent: Command) {
  const waiver = parserErrors(
    parent
      .command("waiver")
      .description("Manage verification, evidence and L3 review waivers")
      .argument("[operation]")
      .addHelpText("after", "\n" + waiverUsage)
      .allowExcessArguments()
      .action(async (operation) => {
        if (operation !== undefined) {
          await currentWorkbench();
          throw new Error(waiverUsage);
        }
        waiver.outputHelp();
      }),
  );

  leaf(waiver, "create", "Request a verification, evidence or L3 review waiver")
    .usage(
      "--task <id> --repo <repo> --reason <text> (--review <seq> --revisit <text> | --sha <head> (--stage <stage> [--baseline-log <path>] | --evidence <configured-kind>))",
    )
    .option("--task <id>")
    .option("--repo <repo>")
    .option("--review <seq>", "Sequence of the current blocked L3 review")
    .option("--revisit <text>", "Conditions for reconsidering the accepted risk")
    .option("--stage <stage>")
    .option("--evidence <configured-kind>")
    .option("--sha <head>")
    .option("--reason <text>")
    .option("--baseline-log <path>")
    .addHelpText("after", "\n" + waiverUsage)
    .action((options) =>
      withLedger(async (db) => {
        const { createWaiverCli } = await import("./cli-waiver");
        createWaiverCli(db, options);
      }),
    );

  leaf(waiver, "list", "List waivers")
    .usage("[--task <id>]")
    .option("--task <id>")
    .action((options) =>
      withLedger(async (db) => {
        const { listWaiversCli } = await import("./cli-waiver");
        listWaiversCli(db, options);
      }),
    );

  leaf(waiver, "revoke [id]", "Revoke a waiver", waiverUsage)
    .usage("<id> [--reason <text>]")
    .option("--reason <text>", "Record the reason for revocation")
    .action((id, options) =>
      withLedger(async (db) => {
        const { revokeWaiverCli } = await import("./cli-waiver");
        revokeWaiverCli(db, id, options.reason);
      }),
    );
}

export function registerLedgerCommands(program: Command) {
  const ledger = parserErrors(
    program
      .command("ledger")
      .description("Manage task ledgers and delivery evidence")
      .argument("[command]")
      .addHelpText("before", ledgerUsage + "\n")
      .allowExcessArguments()
      .action(async (command) => {
        if (command !== undefined) {
          await currentWorkbench();
          throw new Error("Unknown ledger command: " + command);
        }
        ledger.outputHelp();
      }),
  );

  registerTaskCommands(ledger);
  registerEvidenceCommands(ledger);
  registerQueryCommands(ledger);
  registerInspectionCommands(ledger);
  registerHandoffCommands(ledger);
  registerRunbookCommands(ledger);
  registerReleaseCommands(ledger);
  registerFastTrackCommands(ledger);
  registerWaiverCommands(ledger);
  registerWaiverCommands(program);
}
