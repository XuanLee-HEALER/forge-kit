import { type Command, Option } from "commander";
import { collectOption, preserveLeadingOperands } from "../../cli-base/cli-options";
import { commandHelp, reviewRecordUsage, reviewResumeUsage } from "./command-help";

import { withLedger, ledgerExists, leaf, taskLeaf, requireId } from "./command-context";

/** Bind evidence and decision options to their lazily loaded transactional handlers. */
export function registerEvidenceCommands(ledger: Command) {
  taskLeaf(ledger, "decide", "Record a decision")
    .alias("decision")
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
required_roles describes the overall role policy. Phase-enabled tasks use the
latest valid checkpoint as the default base and evaluate the remaining range.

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
      "<task_id> --summary <text> --next <text> [--completed <item>]... [--remaining <item>]... [--risk <note>]... [--spawn [--layout split|tab] [--focus]] [--json]",
    )
    .requiredOption("--summary <text>", "Current task progress")
    .requiredOption("--next <text>", "Exact next step")
    .option("--completed <item>", "Repeat for each completed slice", collectOption)
    .option("--remaining <item>", "Repeat for each remaining slice", collectOption)
    .option("--risk <note>", "Repeat for each risk", collectOption)
    .option("--spawn", "Start a fresh Rex Codex session after recording the relay")
    .addOption(
      new Option("--layout <layout>", "Rex split (default) or tab (new window)").choices(["split", "tab"]),
    )
    .option("--focus", "Focus the new Rex pane")
    .option("--json", "Print JSON receipt")
    .addHelpText(
      "after",
      "\nRecords the latest progress and attached HEADs for an OPEN task and publishes relay.md.\n" +
        "The JSON receipt contains task_id, seq, relay_path, repos (repo, branch, head), and guidance.\n" +
        "After the JSON receipt confirms success, close the old main session, open a new one and run $ready.\n" +
        "\nOn failure, keep the old main session open. Check the OPEN task ID and nonblank --summary and --next.\n" +
        "For snapshot errors, check the attached task checkout and its branch and HEAD.\n" +
        "For write errors, check ledger and card write access. If the card could not be restored,\n" +
        "check the committed relay with forge ledger memory <task_id> --json. Fix the write issue and retry.\n" +
        "With --spawn, the committed receipt includes the Rex result and its recovery guidance.",
    )
    .action(async (taskId, options) => {
      if (!options.spawn && (options.layout !== undefined || options.focus))
        throw new Error("--layout and --focus require --spawn");
      if (!options.spawn) {
        return withLedger(async (db) => {
          if (!taskId) throw new Error("Expected task ID");
          const { recordRelay } = await import("../../ledger/relay/relay");
          console.log(JSON.stringify(recordRelay(db, taskId, options), null, 2));
        });
      }
      const automation = await import("./rex-automation");
      const root = automation.automationRoot();
      return withLedger(async (db) => {
        if (!taskId) throw new Error("Expected task ID");
        const { recordRelay } = await import("../../ledger/relay/relay");
        const result = recordRelay(db, taskId, options);
        const spawn = automation.consumeRelay(db, root, taskId, options, result.seq);
        console.log(JSON.stringify({ ...result, guidance: spawn.guidance, spawn }, null, 2));
        if (!automation.relaySucceeded(spawn)) process.exitCode = 1;
      });
    });

  taskLeaf(ledger, "review-record", "Register an independent review")
    .usage(reviewRecordUsage)
    .option("--repo <repo>")
    .option("--branch <branch>")
    .option("--role <role>", "Required. One of business, quality, simplify or comments.")
    .option("--base <sha>")
    .option("--head <sha>")
    .option("--status <status>", "Required. One of pass, blocked or incomplete.")
    .option("--risk <L1|L2|L3>", "Required for blocked; omit for pass or incomplete. Case-insensitive.")
    .option(
      "--open-issues <ids>",
      "Comma-separated stable IDs for all open issues in a blocked review. Omit for pass or incomplete.",
    )
    .option("--report <file>")
    .option("--summary <text>", "Required. Must not be empty.")
    .option("--session-id <uuid>", "Codex session UUID in 8-4-4-4-12 hexadecimal format.")
    .option("--model <name>")
    .option("--effort <level>")
    .addHelpText(
      "after",
      "\n" +
        "For phase-enabled tasks, omitted base and head use the validated phase review base and live branch HEAD. Other tasks require explicit base and head.\n" +
        "Only a new pass in the current freeze can initialize or advance the unique repository/branch head.\n" +
        "If Git cannot prove forward progress from the baseline and recorded head on that branch, the report can remain recorded without changing the head. Check the attachment and local history.\n" +
        "Use forge ledger memory <task-id> for freshness and forge ledger readiness <task-id> for delivery.\n" +
        "On a blocked L3, two or more blocked reviews since the last pass in this task, repo, branch and freeze return circuit_breaker.triggered, consecutive_blocked, latest_risk and guidance. Stop auto-patching and ask the operator to choose a fix or an rw- waiver.\n" +
        "For blocked reviews, list all open issue IDs in --open-issues, keeping IDs across rounds and removing closed issues. Surrounding whitespace is trimmed, repeated IDs are deduplicated in order, and case is preserved. Empty IDs, internal whitespace and control characters are rejected.\n" +
        "Common IDs in the two latest valid blocked reviews for the same task, repo, branch and role in a requirement cycle return convergence_stalled and stalled_issues. If the current blocked review omits --open-issues, the legacy three-consecutive-blocked rule applies. Stop auto-patching and ask the operator to reassess the upstream abstraction or scope boundary.\n" +
        "Both counts exclude contributions cleared by a matching review-resume. After a breaker triggers, only resume fixing once the operator explicitly approves another round. Record that authorization with forge ledger review-resume. Agents must never release the breaker on their own.\n" +
        "Large review diffs return advisory commit, file and changed-line counts.\n" +
        "To resolve a failed review, cite its #N or seq N in --summary and explain each fix and its verification in the report.",
    )
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { evidenceCommands } = await import("./cli-evidence");
        evidenceCommands["review-record"](db, taskId, options);
      }),
    );

  taskLeaf(ledger, "review-resume", "Record operator-authorized review breaker recovery")
    .usage(reviewResumeUsage)
    .requiredOption("--reason <text>", "Record the operator's explicit authorization for this round.")
    .option("--repo <repo>", "Select an attached repository.")
    .option("--branch <branch>", "Select an attached branch.")
    .option("--role <role>", "Limit recovery to business, quality, simplify or comments; omit for all roles.")
    .option("--json", "Print the event receipt as JSON.")
    .addHelpText("after", "\n" + commandHelp.reviewResume)
    .action((taskId, options) =>
      withLedger(async (db) => {
        const task = requireId(taskId, "Expected a task ID for review-resume");
        const { resumeReview } = await import("../../ledger/review/review-resume");
        const { notifyRex } = await import("../../rex/notify");
        const event = resumeReview(db, task, options);
        console.log(
          options.json
            ? JSON.stringify(event, null, 2)
            : `Recorded review breaker recovery #${event.seq}. Check forge ledger reviews ${task} and forge ledger readiness ${task}.`,
        );
        notifyRex("working");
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
