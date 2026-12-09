import type { Command } from "commander";
import {
  collectOption,
  currentWorkbench,
  preserveLeadingOperands,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../cli/cli-options";
import { assumptionsHelp, commandHelp, reviewRecordUsage } from "./command-help";

import { withLedger, ledgerExists, parserErrors, leaf, taskLeaf } from "./command-context";

/** Register task lifecycle operations without opening a ledger during help generation. */
export function registerTaskCommands(ledger: Command) {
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

/** Bind evidence and decision options to their lazily loaded transactional handlers. */
export function registerEvidenceCommands(ledger: Command) {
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

  taskLeaf(
    ledger,
    "push-sync",
    "Verify and record a Git push to origin",
    "Expected one leading task ID and --repo. See forge ledger push-sync --help.",
  )
    .usage("<task_id> --repo <repo> [--branch <branch>] [--ref <remote-ref>]")
    .option("--repo <repo>", "Required. Repository attached to the task.")
    .option("--branch <branch>", "Select the attachment when the repository has multiple branches.")
    .option("--ref <remote-ref>", "Verify a specific origin ref, using refs/heads/ for branch names.")
    .addHelpText("after", "\n" + commandHelp.pushSync)
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands["push-sync"](db, taskId, options);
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

/** Install task queries and their existing output modes in help order. */
export function registerQueryCommands(ledger: Command) {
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

/** Bind readiness, cost and chain inspection commands without loading the audit engine. */
export function registerInspectionCommands(ledger: Command) {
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
