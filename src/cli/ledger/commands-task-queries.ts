import type { Command } from "commander";
import {
  collectOption,
  currentWorkbench,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../../cli-base/cli-options";
import { commandHelp, costHelp } from "./command-help";

import { withLedger, ledgerExists, parserErrors, leaf, taskLeaf } from "./command-context";

/** Install task queries and their existing output modes in help order. */
export function registerQueryCommands(ledger: Command) {
  const memory = ledger
    .command("memory <task_id>")
    .description("Rebuild one task's memory from the ledger")
    .allowExcessArguments(false)
    .option("--json", "Print structured data with the rendered Markdown")
    .option("--refresh", "Atomically replace this task's memory.md")
    .addHelpText("after", "\n" + commandHelp.memory)
    .action(async (taskId, options) => {
      const { memoryText } = await import("../../ledger/memory/memory-text");
      let phase = "Read task memory";
      try {
        if (!(await ledgerExists())) throw new Error("No task ledger in this workbench");
        await withLedger(async (db) => {
          const { taskMemory } = await import("../../ledger/memory/memory");
          const result = taskMemory(db, taskId);
          if (options.refresh) {
            phase = "Refresh task memory";
            const { writeMemory } = await import("../../ledger/memory/memory-file");
            writeMemory(db.workbenchRoot, taskId, result.markdown);
          }
          process.stdout.write(options.json ? JSON.stringify(result, null, 2) + "\n" : result.markdown);
        }, true);
      } catch (error) {
        const message = memoryText(error instanceof Error ? error.message : null);
        if (message?.startsWith("Task not found: ") || message === "No task ledger in this workbench")
          throw new Error(message);
        throw new Error(phase + " failed" + (message ? ": " + message : ""));
      }
    });
  reportParseErrors(memory, () => {
    throw new Error("Usage: forge ledger memory <task_id> [--json] [--refresh]");
  });

  leaf(ledger, "list", "List all tasks, most recently updated first")
    .option("--json", "Output a JSON array instead of task summaries")
    .addHelpText(
      "after",
      "forge ledger list --json returns [] when empty. parent_task_id is null for roots. children lists direct task_id, status and absorbed/discarded/pending repo names.",
    )
    .action((options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.list(db, Boolean(options.json));
      }, "compatible"),
    );
  taskLeaf(ledger, "show", "Show one task including its direct children and evidence")
    .option("--json", "Output the status JSON object")
    .addHelpText(
      "after",
      "forge ledger show feature --json returns the same fields as status --task feature. Unknown ID exits 1.",
    )
    .action((task, options) =>
      withLedger(async (db) => {
        if (!task) throw new Error("Expected task ID");
        const { queryCommands } = await import("./cli-queries");
        queryCommands.status(db, { ...options, task }, !options.json);
      }, "compatible"),
    );
  leaf(ledger, "status", "Show task status")
    .addHelpText(
      "after",
      "With --task, returns {task, spec, repos, blockers, events, evidence}. task.parent_task_id is null for roots. task.children lists direct IDs, status and absorbed/discarded/pending repo names. Without filters, shows OPEN tasks. Unknown ID exits 1.",
    )
    .usage("[--task <id> | --repo <repo> --branch <branch>] [--json]")
    .option("--task <id>")
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--json")
    .action((options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.status(db, options);
      }, "compatible"),
    );

  leaf(ledger, "query", "Search task ledgers")
    .usage(
      "[--q <fts>] [--repo <repo>] [--status <OPEN|HANDED_OFF|CLOSED|CANCELLED|ABANDONED>] [--since <iso>] [--limit <count>] [--json]",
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
      }, "compatible"),
    );

  leaf(ledger, "verify", "Verify the event chain")
    .usage("[--task <id>] [--json]")
    .option("--task <id>")
    .option("--json")
    .action((options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.verify(db, options);
      }, "compatible"),
    );

  taskLeaf(ledger, "close", "Close and archive a task")
    .addHelpText(
      "after",
      "Unresolved children block even forced closure. Close and absorb or discard their pending repositories, or cancel active children. Forced child closures cannot be absorbed.",
    )
    .usage(
      "<task_id> [--summary <text>] [--session-id <id>] [--no-archive] [--force|--force-incomplete --reason <text>] [--actor <name>]",
    )
    .option("--summary <text>")
    .option("--session-id <id>")
    .option("--no-archive", "Skip archiving")
    .option("--force-incomplete")
    .option("--force", "Alias for --force-incomplete")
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
    .addHelpText(
      "after",
      "Resolve all child tasks before cancelling a parent. A cancelled child no longer blocks the parent.",
    )
    .usage("<task_id> --reason <text> [--actor <name>]")
    .option("--reason <text>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.cancel(db, taskId, options);
      }),
    );

  taskLeaf(ledger, "abandon", "Abandon an OPEN task")
    .addHelpText(
      "after",
      [
        "Permanently abandon a task without delivery verification. Immediately releases its specification and test locks. Resolve all child tasks before abandoning a parent. An abandoned child no longer blocks the parent. Cannot be reopened.",
        "",
        'Example: forge ledger abandon demo --reason "Superseded"',
        "Success: Task demo: ABANDONED",
        'With --json, returns the updated task record, including {"task_id":"demo","status":"ABANDONED"}.',
        "Failures report a reason on stderr and exit nonzero without a new abandonment event or status change. Correct invalid input or resolve pending children before retrying. For a task that is already terminal, inspect its history with ledger show; it cannot be abandoned again.",
      ].join("\n"),
    )
    .usage("<task_id> --reason <text> [--json] [--actor <name>]")
    .option("--reason <text>", "Required nonblank reason recorded in the audit event")
    .option("--json", "Output the updated task record as JSON")
    .option("--actor <name>", "Audit actor (blank values also use the default)", "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.abandon(db, taskId, options);
      }),
    );

  leaf(ledger, "prune", "Prune expired ledger, run or audit data")
    .usage(
      "(--before <days> | --runs-only | --heavy-runs [--task <task_id>...] | --active-caches [--task <task_id>...] | --audit-traces-only) [--apply]",
    )
    .option("--before <days>")
    .option("--audit-traces-only")
    .option("--runs-only")
    .option(
      "--heavy-runs",
      "Preview terminal task (CLOSED, CANCELLED, ABANDONED) clones, node_modules and temporary data directories (>=256 MiB by default). Under built-in selection: Save reports outside clones and dependencies first. Unknown formats and registered reports are retained in ordinary directories. extensions.runs_cleanup.extra_globs and reclaimable_globs also select files and entire directories, including unregistered reports and other unprotected contents. protect_globs, registered reports, top-level memory.md and live work take precedence. Reclaimable selections also preserve nested memory.md, logs, handoffs, acceptance and receipt files and directories. Requires the manual cleanup trigger. Inspect retained and candidates before adding --apply. See forge instance contract runs_cleanup.",
    )
    .option(
      "--active-caches",
      "Preview configured extra_globs and reclaimable_globs for opted-in OPEN tasks, preserving recent groups, protected evidence and live work. Requires the manual cleanup trigger.",
    )
    .option("--json", "Output JSON (default for heavy runs and active caches)")
    .option(
      "--task <task_id>",
      "Restrict --heavy-runs to a terminal task (CLOSED, CANCELLED, ABANDONED). Repeat to select multiple tasks. For --active-caches, select OPEN tasks.",
      collectOption,
    )
    .option("--apply")
    .action(async (options) => {
      if ((options.heavyRuns || options.activeCaches) && !(await ledgerExists()))
        throw new Error("No task ledger in this workbench");
      return withLedger(
        async (db) => {
          const { queryCommands } = await import("./cli-queries");
          queryCommands.prune(db, options);
        },
        Boolean((options.heavyRuns || options.activeCaches) && !options.apply),
      );
    });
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
    .addHelpText(
      "after",
      "\n" +
        commandHelp.readiness +
        "\nUnresolved children block readiness across all repositories, including with --repo. Close or cancel active children, then absorb or discard remaining closed scopes.\n" +
        "JSON advisories show large delivery diffs and suggest splitting changes into logical slices.",
    )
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
    .usage("[<task_id> | --task <id>] [--days <n>] [--json]")
    .option("--task <id>", "Select one task by ID")
    .option("--days <n>", "Include tasks created in the last n days")
    .option("--json", "Print one JSON report")
    .addHelpText("after", costHelp)
    .action(async (taskId, options) => {
      if (taskId !== undefined && options.task !== undefined && taskId !== options.task)
        throw new Error("Conflicting task IDs. Use the same ID with --task and the positional argument.");
      const { findWorkbenchRoot } = await import("../../workbench/config");
      const { costCli } = await import("../../ledger/cost/cost");
      costCli(findWorkbenchRoot(), taskId ?? options.task, options);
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
