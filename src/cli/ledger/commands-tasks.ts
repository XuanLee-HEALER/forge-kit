import type { Command } from "commander";
import { collectOption } from "../../cli-base/cli-options";
import { assumptionsHelp } from "./command-help";

import { withLedger, leaf, taskLeaf } from "./command-context";

export { registerEvidenceCommands } from "./commands-task-evidence";
export { registerQueryCommands, registerInspectionCommands } from "./commands-task-queries";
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
    .alias("spec-freeze")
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
      "<task_id> --scope <requirement|invariant|tech_spec|test_spec|addendum> --reason <text> [--repo <repo>]... [--spec-dir <dir>] [--actor <name>]",
    )
    .addHelpText(
      "after",
      "\nFor full tasks, addendum permits appended Markdown entries and derived spec edits. Preserve SSOT and all frozen entries; conflicts require requirement/invariant and full review.",
    )
    .option("--scope <scope>")
    .option("--reason <text>")
    .option(
      "--repo <repo>",
      "Restrict review invalidation to an attached repository (repeatable; default: all task repositories)",
      collectOption,
    )
    .option(
      "--spec-dir <dir>",
      "Pre-bind a new full specification directory for requirement/invariant reconfirmation",
    )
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
