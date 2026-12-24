import type { Command } from "commander";
import {
  collectOption,
  currentWorkbench,
  preserveLeadingOperands,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../../cli-base/cli-options";
import { assumptionsHelp, commandHelp, costHelp, reviewRecordUsage } from "./command-help";

import { withLedger, ledgerExists, parserErrors, leaf, taskLeaf, requireId } from "./command-context";

const childDefaultBranchHelp = `
Default branch checks can use a valid local remote HEAD when fetch and push
share a destination. Forge does not refresh it automatically. After the remote
default branch is renamed, the new default may pass and the old one may still
be blocked until you update the tracking refs with git fetch <remote> and then
run git remote set-head <remote> -a. With a separate push destination, Forge
queries the actual push endpoint. Check that endpoint and its connectivity
if the lookup fails.`;

const childSessionHelp = `
The first valid session ID wins: --session-id, CODEX_THREAD_ID, then
FORGE_SESSION_ID. If it matches the parent's latest open or reopen session,
the command exits 1 without changes. Keep QA and iteration for the same work
in the original task. For separate work, open an independent session and run
$subtask. Reopen an existing child from a session separate from the parent.`;

/** Register task lifecycle operations without opening a ledger during help generation. */
export function registerTaskCommands(ledger: Command) {
  leaf(ledger, "open [task_id]", "Open a task ledger or a direct child on a separate branch")
    .usage(
      "(<task_id> | --id <id>) [--parent <id>] --title <text> [--session-id <id>] [--endpoint <endpoint>] [--depth <targeted|full>] [--repo <repo> --branch <branch> [--worktree <path>] [--base <sha>] [--head <sha>]] [--actor <name>]",
    )
    .option("--session-id <id>")
    .option("--id <id>", "Task identifier, alternative to the positional ID")
    .option("--parent <id>", "OPEN or HANDED_OFF top-level task with an owner session")
    .addHelpText(
      "after",
      `
Example: forge ledger open fix --parent feature --title Fix --endpoint local --repo . --branch fix
Set the parent's session when opening it (--session-id, CODEX_THREAD_ID or
FORGE_SESSION_ID). A child cannot have its own children. Child sessions cannot
merge, push or open PRs to main/default branches or release to production.
A child uses local, push or fat only (default: instance endpoint). Delivery still
requires instance support and authorization. Use a distinct non-default branch.
On a shared repo --base defaults to the parent tip and must be reachable from
both branches. Returns the task as JSON. Invalid relationships exit 1 without creating a task.
${childSessionHelp}
${childDefaultBranchHelp}`,
    )
    .option("--title <text>")
    .option("--endpoint <ep>")
    .option("--depth <depth>", undefined, "full")
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--worktree <path>")
    .option("--base <sha>")
    .option("--head <sha>")
    .option("--actor <name>", undefined, "agent")
    .action((taskId, options) =>
      withLedger(async (db) => {
        if (taskId !== undefined && options.id !== undefined && taskId !== options.id)
          throw new Error("Conflicting task IDs");
        const { taskCommands } = await import("./cli-tasks");
        taskCommands.open(db, { ...options, id: taskId ?? options.id });
      }),
    );

  taskLeaf(ledger, "absorb", "Accept a closed child's already merged work or discard pending repos")
    .usage("<parent_id> --child <child_id> [--repo <r> ... | --discard --reason <text>] [--json]")
    .requiredOption("--child <id>", "Direct CLOSED child")
    .option("--repo <r>", "Repeat to select repositories atomically (default: all pending)", collectOption)
    .option("--discard", "Discard all pending repos without changing Git or inherited evidence")
    .option("--reason <text>", "Required nonblank reason for discard only")
    .option("--json", "Print the full receipt as JSON instead of a summary")
    .addHelpText(
      "after",
      `
Run in the OPEN parent's original or reopened session (CODEX_THREAD_ID or
FORGE_SESSION_ID). Resume a handed-off parent first. Merge existing branches
yourself. New repos retain the child's branch. Forced closures can only be
discarded or reopened and completed before acceptance. Any disposition, even
partial, prevents reopening. Unselected repositories keep blocking the parent.
Use --discard --reason "superseded" to abandon only the unresolved part.
For a new repo, keep tests matching parent locks clean at the closed revision.
Example: forge ledger absorb feature --child fix --repo . --json
Returns parent_id, child_id, repos, close_seq, close_hash and results by repo. Inspect
old_head/new_head, child_head, review, verification.inherited, gaps and next_steps.
Review covers proven intervals only. Review any merge edits at the listed commit.
Verify can carry over from the exact child HEAD to the new parent HEAD when the
Git trees match and the effective passing receipt meets the required depth,
ordered stages and both heads' current policies for its execution environment.
A repo configured for worktree accepts worktree or isolated receipts. A repo
configured for isolated requires isolated receipts.
For a frozen parent with the same tree, each required evidence kind can inherit
an eligible pass for the same repo at the exact child HEAD, including a valid
advancement. The child evidence must be effective before normal closure.
Applicable parent results take precedence. Obtain the parent endpoint's delivery
receipts independently.
Exit 0 records the disposition even with evidence gaps. Run readiness after
supplementing evidence. Identical retries reuse receipts (reused=true).
Wrong owner, conflicts or unprovable versions exit 1 without partial updates.
Correct the selection or Git history before retrying. Discard never undoes a merge.`,
    )
    .action((id, options) =>
      withLedger(async (db) => {
        const { absorb } = await import("../../ledger/absorb/absorb");
        const receipt = absorb(db, id, options);
        if (options.json) console.log(JSON.stringify(receipt, null, 2));
        else {
          const { printAbsorption } = await import("./cli-queries");
          printAbsorption(receipt);
        }
      }),
    );

  taskLeaf(ledger, "attach", "Attach a repository and branch")
    .addHelpText(
      "after",
      `Children require a separate non-default branch. A shared repo defaults to the parent tip.
The --base commit must be an ancestor of both tips. Invalid bindings exit 1 without changes.
${childDefaultBranchHelp}`,
    )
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
    .addHelpText(
      "after",
      `A child requires an active parent, valid short branches and no prior acceptance or discard.
Child endpoints: local, push, fat. Start a new child after any disposition.
${childSessionHelp}
${childDefaultBranchHelp}`,
    )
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
    .addHelpText(
      "after",
      "Children accept only local, push or fat. Actual delivery requires separate instance support and authorization.",
    )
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
    .addHelpText(
      "after",
      "Top-level: local, pr, fat, prod. Child: local, push, fat only. Registration does not authorize delivery.",
    )
    .usage(
      "<task_id> --endpoint <local|push|pr|fat|prod> --reason <text> [--depth <targeted|full>] [--session-id <id>] [--actor <name>]",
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
    .usage(
      "<task_id> --scope <requirement|invariant|tech_spec|test_spec|addendum> --reason <text> [--actor <name>]",
    )
    .addHelpText(
      "after",
      "\nFor full tasks, addendum permits appended Markdown entries and derived spec edits. Preserve SSOT and all frozen entries; conflicts require requirement/invariant and full review.",
    )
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

  taskLeaf(ledger, "review-plan", "Plan independent review for a fixed local Git range")
    .usage("<task_id> [--repo <repo>] [--branch <branch>] [--base <sha>] [--head <sha>] [--json]")
    .option("--repo <repo>", "Select an attached repository")
    .option("--branch <branch>", "Select an attached branch")
    .option("--base <sha>", "Explicit commit SHA; defaults to the first dispatch range")
    .option("--head <sha>", "Commit SHA, defaulting to the local branch tip")
    .option("--json", "Print the plan as JSON")
    .addHelpText(
      "after",
      `
The range must be on the attached branch's history, after or at the task baseline
with a strictly later head. At 30 handwritten changed files or 1500 handwritten
added and deleted lines the tier is partitioned.

pending_ranges lists all coverage gaps, with roles, tier and stats for each gap.
dispatch_ranges groups all roles needing review by registerable base..head,
with tier and stats for the actual review to assign. Its head is the live tip,
and its tree diff is nonempty. With no explicit range the top-level range and
stats describe the first dispatch range, or the baseline..tip range when empty.
An explicit selection changes only the top-level range and stats. An empty
dispatch_ranges array means there is no range to dispatch. Always check blockers
separately for unresolved issues, even when the coverage gaps are empty.
required_roles describes the overall role policy.

Examples: a gap H1..H2 with tip H3 dispatches H1..H3. When H3 has the same
tree as H1, the dispatch widens to the task baseline. If one role needs a full
review and another needs a small tail review, dispatch each with its own tier.

Scale excludes common dependency lock files, regular files in generated/ or
__generated__/ directories, *.generated.* and *.gen.* names, and files with a
leading comment marked @generated or DO NOT EDIT with a generated source.
Both sides of a modification or rename must qualify. Role triggers inspect
every changed path, including both sides of a rename.`,
    )
    .action(async (taskId, options) => {
      const id = requireId(taskId, "Expected a task ID for review-plan");
      if (!(await ledgerExists())) throw new Error("No task ledger in this workbench");
      await withLedger(async (db) => {
        const { reviewPlan, formatReviewPlan } = await import("../../ledger/review/review-plan");
        const plan = await reviewPlan(db, id, options);
        console.log(options.json ? JSON.stringify(plan, null, 2) : formatReviewPlan(plan));
      }, true);
    });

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

  taskLeaf(ledger, "relay", "Record progress for the next main session")
    .usage(
      "<task_id> --summary <text> --next <text> [--completed <item>]... [--remaining <item>]... [--risk <note>]...",
    )
    .requiredOption("--summary <text>", "Current task progress")
    .requiredOption("--next <text>", "Exact next step")
    .option("--completed <item>", "Repeat for each completed slice", collectOption)
    .option("--remaining <item>", "Repeat for each remaining slice", collectOption)
    .option("--risk <note>", "Repeat for each risk", collectOption)
    .addHelpText(
      "after",
      "\nRecords the latest progress and attached HEADs for an OPEN task and publishes relay.md.\n" +
        "The JSON receipt contains task_id, seq, relay_path, repos (repo, branch, head), and guidance.\n" +
        "After the JSON receipt confirms success, close the old main session, open a new one and run $ready.\n" +
        "\nOn failure, keep the old main session open. Check the OPEN task ID and nonblank --summary and --next.\n" +
        "For snapshot errors, check the attached task checkout and its branch and HEAD.\n" +
        "For write errors, check ledger and card write access. If the card could not be restored,\n" +
        "check the committed relay with forge ledger memory <task_id> --json. Fix the write issue and retry.",
    )
    .action((taskId, options) =>
      withLedger(async (db) => {
        if (!taskId) throw new Error("Expected task ID");
        const { recordRelay } = await import("../../ledger/relay/relay");
        console.log(JSON.stringify(recordRelay(db, taskId, options), null, 2));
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
    .option("--session-id <uuid>", "Codex session UUID in 8-4-4-4-12 hexadecimal format.")
    .option("--model <name>")
    .option("--effort <level>")
    .addHelpText(
      "after",
      "\n" +
        "Only a new pass in the current freeze can initialize or advance the unique repository/branch head.\n" +
        "If Git cannot prove forward progress from the baseline and recorded head on that branch, the report can remain recorded without changing the head. Check the attachment and local history.\n" +
        "Use forge ledger memory <task-id> for freshness and forge ledger readiness <task-id> for delivery.\n" +
        "On a blocked L3, two or more blocked reviews since the last pass in this task, repo, branch and freeze return circuit_breaker.triggered, consecutive_blocked, latest_risk and guidance. Stop auto-patching and ask the operator to choose a fix or an rw- waiver.\n" +
        "Three consecutive blocked reviews for the same task, repo, branch and role in a requirement cycle return convergence_stalled. Stop auto-patching and ask the operator to reassess the upstream abstraction or scope boundary.\n" +
        "Large review diffs return advisory commit, file and changed-line counts.\n" +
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

  leaf(ledger, "prune", "Prune expired ledger, run or audit data")
    .usage(
      "(--before <days> | --runs-only | --heavy-runs [--task <task_id>...] | --audit-traces-only) [--apply]",
    )
    .option("--before <days>")
    .option("--audit-traces-only")
    .option("--runs-only")
    .option(
      "--heavy-runs",
      "Preview CLOSED task clones, node_modules and temporary data directories (>=256 MiB by default). Save reports outside clones and dependencies first. Unknown formats and registered reports are retained in ordinary directories. extensions.runs_cleanup.extra_globs also selects files and entire directories, including unregistered reports. protect_globs, registered reports and top-level memory.md take precedence. Inspect retained and candidates before adding --apply. See forge instance contract runs_cleanup.",
    )
    .option(
      "--task <task_id>",
      "Restrict --heavy-runs to a CLOSED task. Repeat to select multiple tasks.",
      collectOption,
    )
    .option("--apply")
    .action(async (options) => {
      if (options.heavyRuns && !(await ledgerExists())) throw new Error("No task ledger in this workbench");
      return withLedger(async (db) => {
        const { queryCommands } = await import("./cli-queries");
        queryCommands.prune(db, options);
      }, Boolean(options.heavyRuns));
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
