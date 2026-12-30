import { registerBreakGlassCommands } from "../guard/break-glass-cli";
import { type Command, Option } from "commander";
import {
  collectOption,
  currentWorkbench,
  legacyParseError,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../cli-base/cli-options";
import type { GitDriftCliOptions } from "../workbench-ops/wb-git-drift";
import type { VerifyOptions } from "../verify/wb-verify";
import { redactSecrets } from "../shared/redact";

type VerifyCommandOptions = VerifyOptions & { plan?: boolean; json?: boolean; reuse?: boolean };

/**
 * Register verification options and preserve the explicit command after the first separator verbatim.
 * Load the verifier during execution and derive the exit status from its result.
 */
function registerVerifyCommand(program: Command) {
  const verify = program
    .command("verify")
    .description("Run configured or targeted verification")
    .option("--task <task-id>", "Select an OPEN task; defaults to the unique match for this checkout")
    .option("--repo <repo>", "Select a repository")
    .option("--cwd <checkout>", "Select a checkout")
    .option("--mode <mode>", "Run configured stages with all")
    .option(
      "--stage <stage-id>",
      "Run an active phase stage and its dependencies (repeatable)",
      collectOption,
    )
    .option("--profile <name>", "Select a named verification plan")
    .option(
      "--narrow-stage <stageId=reason>",
      "Skip a selected stage with an evidence-based reason (repeatable)",
      collectOption,
    )
    .option("--replace", "Replace an active verification of the same SHA (full verification only)")
    .option(
      "--plan",
      "Preview configured stages, static preflight and non-inheritance reasons without executing or recording verification",
    )
    .option("--json", "Print JSON (default for execution)")
    .option("--no-reuse", "Disable whole-receipt and stage-proof reuse")
    .option("--isolated", "Run in a temporary checkout, with declared prepare actions before verification")
    .option("--offline", "Set FORGE_VERIFY_OFFLINE=1 for prepare actions")
    .option("--fixture-env <name>", "Allow an environment fixture", collectOption)
    .option("--kind <kind>", "Record targeted lint, test, build, or hurl evidence")
    .addHelpText(
      "after",
      `
  forge verify [--task <task-id>] [--repo <repo>] [--cwd <checkout>] [--mode all] [--isolated] [--offline] [--replace]
  forge verify [--task <task-id>] [--repo <repo>] [--isolated] [--offline] --kind lint|test|build|hurl -- <command> [args...]
    The default worktree environment uses the clean task checkout and its existing dependencies.
    An isolated run executes the configured prepare list in order. An empty list starts verification
    directly, regardless of lockfiles. Each prepare action implements its tool's offline behavior.
    A preparation failure, timeout, changed HEAD or tracked edit stops the run before stages.
    Fix the action or its inputs and retry. A matching full receipt skips preparation and stages.
    JSON counts describe the current invocation: executed_count counts stages actually run,
    reused_count counts stages inherited from earlier receipts at the same or a different commit, and
    skipped_count counts stages skipped by selection conditions. Top-level reused: true indicates
    whole-receipt reuse. Its results are
    from the original receipt identified by receipt_seq, with no new executions or inheritances.
    Example JSON fields for a mixed run:
      {"executed_count":2,"reused_count":1,"skipped_count":1}
    Example JSON fields for whole-receipt reuse on the same HEAD:
      {"reused":true,"receipt_seq":42,"executed_count":0,"reused_count":0,"skipped_count":1}
    Plan JSON ok reports static preflight. A skip can mean exclusion by selection or explicit
    narrowing; prior_pass_seq and prior_pass_sha identify independently verified earlier proof.
    A plan records no proof and formal execution rechecks the environment.
    Configured stages that actually start include non_inherited_reason and optional non_inherited_detail
    in their results and ledger events, whether they pass or fail. A plan includes the same explanation
    for stages with a run decision and retains invalidation_reason. Whole-receipt reuse, inherited,
    skipped, narrowed and unstarted stages omit both fields. Detail is limited to 160 characters and
    unsafe samples are omitted. Older receipts without these fields remain valid under existing rules.
    Diagnostics do not affect policy digests, reuse keys, inheritance eligibility or readiness.
    Non-inheritance reasons (the first actual obstacle in the existing decision order):
      no_reuse_flag               --no-reuse was specified (takes precedence over always).
      always_stage                The stage declares always: true.
      no_prior_receipt            No historical candidate exists for this stage.
      no_prior_receipt_in_freeze  No candidate in this freeze; an earlier pass cannot be reused.
      dependency_reexecuted       A dependency requires execution; detail may name the stage.
      affected_paths_changed      Changed paths affect the stage; detail may show 1–3 relative paths.
      unconditional_cross_commit  Across commits, the stage lacks finite path filtering.
      policy_or_execution_changed Policy, execution, environment or fixture proof differs.
      prior_stage_not_passed      Prior stage failed or lacks proof of original execution.
      history_or_scope_ineligible History or scope does not qualify for inheritance.
    In an ACTIVE phase, repeat --stage to execute the requested stages and their dependencies.
    Use --profile to select a configured named plan. Repeat --narrow-stage to skip selected stages
    with an evidence-based reason. Narrowed results count toward full verification only with valid prior proof.
    Phase verification requires a separate final full run before task delivery.
    Full verification automatically supersedes an active run of a different SHA for the same task and
    repository. A concurrent run of the same SHA is rejected unless you pass --replace.
    A run with zero tests can pass when the command exits 0 and verification checks succeed.
    Only a new default-plan full pass in the current freeze can initialize or advance the unique repository/branch
    head. Failed, targeted, phase and whole-receipt reused results leave it unchanged. A receipt
    can remain recorded if Git cannot prove forward progress from the baseline and recorded head
    on that branch. Check the attachment and local history, then use forge ledger memory <task-id>
    for freshness and forge ledger readiness <task-id> for delivery.`,
    );

  let forwarded: string[] | undefined;
  const parseOptions = verify.parseOptions.bind(verify);
  verify.parseOptions = (argv) => {
    // Commander owns the options to the left of its separator. Keep everything
    // to the right verbatim, including flags, separators, and empty operands.
    const separator = argv.indexOf("--");
    forwarded = separator === -1 ? undefined : argv.slice(separator + 1);
    return parseOptions(separator === -1 ? argv : argv.slice(0, separator));
  };
  preserveOptionValueSyntax(verify);
  verify.action(async (options: VerifyCommandOptions) => {
    try {
      options.noReuse = options.reuse === false;
      if (options.plan) {
        const { verifyPlanCli, formatVerificationPlan } = await import("../verify/verification-plan");
        const result = verifyPlanCli(options, forwarded);
        if (options.json) printResult(result);
        else {
          console.log(formatVerificationPlan(result));
          process.exitCode = result.ok ? 0 : 1;
        }
        return;
      }
      const { verifyCli } = await import("../verify/wb-verify");
      printResult(verifyCli(options, forwarded));
    } catch (error) {
      throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
    }
  });
}

function printResult(result: { ok: boolean }) {
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}

/**
 * Register evaluation and execution against a supplied approval envelope.
 * Check the current workbench before running the action or reporting legacy parse errors.
 */
function registerShipCommands(program: Command) {
  const ship = program
    .command("ship")
    .description("Evaluate or execute an approved delivery")
    .enablePositionalOptions()
    .action(async () => {
      await currentWorkbench();
      throw new Error("Expected forge ship evaluate|run --envelope <id>");
    });
  for (const action of ["evaluate", "run"] as const) {
    const command = ship
      .command(action)
      .description(action === "evaluate" ? "Check delivery eligibility" : "Execute an approved delivery")
      .usage("--envelope <id> [--dry-run] [--json]")
      .option("--envelope <id>", "Required. Select an approval envelope")
      .option("--json", "Print JSON")
      .option("--dry-run", "Evaluate eligibility without executing")
      .action(async (options: { envelope?: string; dryRun?: boolean }) => {
        await currentWorkbench();
        const { shipCli } = await import("../ship/forge-ship");
        printResult(shipCli(action, options));
      });
    preserveOptionValueSyntax(command);
    reportParseErrors(command, async (error, cmd) => {
      await currentWorkbench();
      throw legacyParseError(error, cmd);
    });
  }
  reportParseErrors(ship, async () => {
    await currentWorkbench();
    throw new Error("Expected forge ship evaluate|run --envelope <id>");
  });
}

/**
 * Register status inspection and branch or worktree cleanup. Cleanup applies only with the
 * explicit apply option, and command actions resolve the workbench before loading Git logic.
 */
function registerGitCommands(program: Command) {
  const git = program
    .command("git")
    .description("Inspect and sweep workbench repositories")
    .enablePositionalOptions()
    .addHelpText(
      "after",
      `
  forge git <status|sweep|drift> [options]
  status [--prs] [--json] [--repo <name>] [--all-discovered]
  sweep  [--apply] [--repo <name>] [--keep <regex>] [--no-fetch] [--all-discovered] [--task <id>]...
  drift  --ours <rev> --target <rev> [--base <rev>] [--mode <forward|integrate>] [--repo <name>] [--task <task-id>] [--profile <name>] [--json] [--strict]`,
    )
    .action((_options, command: Command) => command.outputHelp());
  const status = git
    .command("status")
    .alias("git")
    .description("Show worktree and branch status")
    .option("--prs", "Include pull requests")
    .option("--json", "Print JSON")
    .option("--repo <name>", "Select a repository")
    .option("--all-discovered", "Include unregistered repositories")
    .action(async (options: { prs?: boolean; json?: boolean; repo?: string; allDiscovered?: boolean }) => {
      const root = await currentWorkbench();
      const { showGitStatus } = await import("../workbench-ops/wb-git");
      showGitStatus(root, options);
    });
  const sweep = git
    .command("sweep")
    .description("Inspect or remove merged branches and worktrees")
    .option("--apply", "Apply the proposed cleanup")
    .option("--task <id>", "Repeat to select CLOSED tasks", collectOption)
    .option("--repo <name>", "Select a repository")
    .option("--keep <regex>", "Keep matching branches")
    .option("--no-fetch", "Skip fetching remotes")
    .option("--all-discovered", "Include unregistered repositories")
    .action(
      async (options: {
        apply?: boolean;
        task?: string[];
        repo?: string;
        keep?: string;
        fetch?: boolean;
        allDiscovered?: boolean;
      }) => {
        const root = await currentWorkbench();
        const { sweepMergedBranches } = await import("../workbench-ops/wb-git");
        sweepMergedBranches(root, {
          apply: Boolean(options.apply),
          taskIds: options.task,
          repo: options.repo,
          keepPattern: options.keep,
          fetch: options.fetch,
          includeUnregistered: Boolean(options.allDiscovered),
        });
      },
    );
  const drift = git
    .command("drift")
    .description("Analyze collaboration drift between local commits")
    .requiredOption("--ours <rev>", "Our candidate commit")
    .requiredOption("--target <rev>", "Target commit")
    .option("--base <rev>", "Our baseline commit")
    .addOption(
      new Option("--mode <mode>", "Analysis mode").choices(["forward", "integrate"]).default("forward"),
    )
    .option("--repo <name>", "Select a registered repository")
    .option("--task <task-id>", "Read an attachment baseline when --base is absent")
    .option("--profile <name>", "Select a verification plan")
    .option("--json", "Print JSON")
    .option("--strict", "Exit 2 unless the verdict is benign_drift")
    .addHelpText(
      "after",
      `
  forward (default) requires ours to be an ancestor of target. The baseline is
    --base, or the matching task attachment's base_sha from --task. If ancestry
    is lost, the analysis returns not_ancestor without requiring a baseline.
  integrate supports diverged histories with a common ancestor. The baseline
    is --base, then the matching task attachment's base_sha, then the merge base.
    Git simulates the merge in a private temporary object store.

  Prerequisites and recovery:
    Use a local repository with complete history and all required Git objects.
    Unshallow shallow repositories and restore missing objects through your
    normal repository workflow before retrying.
    Use Git with --attr-source support for commit-scoped attributes and
    merge-tree --write-tree support for integrate and forward merge replay.
    Upgrade an unsupported Git version before retrying. Merge simulations
    cannot use custom merge drivers or defaults; use a compatible repository.
    The analysis runs offline with isolated temporary storage outside the
    checkout and Git directories. It does not fetch, modify repository refs,
    index, worktree or objects, execute verification, or change evidence,
    active fixtures or the ledger.
    Correct invalid inputs or repository/configuration failures before retrying.
    A failed analysis cannot authorize evidence reuse.

  Verdicts:
    benign_drift           Retain eligible existing evidence and active fixtures.
    overlap_needs_scoping  Assess overlap_files and record the semantic assessment.
    conflict_reverify      Reverify the affected stage scope conservatively.
    not_ancestor           Do not treat this result as proof of evidence reuse.

  Exit status: 0 for every valid analysis by default; with --strict, 0 only
    for benign_drift and 2 for the other three verdicts. Invalid input or failed
    analysis exits 1.

  JSON result:
    ours_files           Changed paths from baseline to ours.
    theirs_files         Changed paths from ours (forward) or merge base (integrate)
                         to target.
    conflict_files       Paths identified by Git's real three-way merge simulation,
                         including conflicts replayed from forward merge history.
    overlap_files        Paths changed on both sides, excluding conflict_files.
    disjoint_theirs_files  Their changed paths outside our changes and conflicts.
    affected_stages and unaffected_stages describe relative impact from conflict
    and overlap paths in the selected verification plan, including input and
    dependency effects. They do not establish that existing evidence is valid.
    With not_ancestor, all path and stage lists are empty and confer no evidence
    reuse assurance.
    scoping_context contains conflict_files, overlap_files and per-path files
    with ours/theirs added and deleted line counts (null for binary counts);
    it is null for benign_drift and not_ancestor.

  Example:
    forge git drift --ours candidate --target shared --base baseline --json
    {"verdict":"benign_drift","ours_files":["a.txt"],"theirs_files":["b.txt"],
     "conflict_files":[],"overlap_files":[],"disjoint_theirs_files":["b.txt"],
     "affected_stages":[],"unaffected_stages":["unit"],"scoping_context":null}
`,
    )
    .allowExcessArguments(false)
    .action(async (options: GitDriftCliOptions) => {
      let root: string;
      try {
        root = await currentWorkbench();
      } catch {
        throw new Error("Git drift could not resolve the active workbench");
      }
      const { gitDriftCli } = await import("../workbench-ops/wb-git-drift");
      gitDriftCli(root, options);
    });
  preserveOptionValueSyntax(drift);
  reportParseErrors(drift, () => {
    throw new Error("Invalid Git drift arguments; see forge git drift --help");
  });
  reportParseErrors(git, async (_error, cmd) => {
    await currentWorkbench();
    throw new Error(`Unknown forge git command: ${cmd.args[0]}`);
  });
  for (const command of [status, sweep]) {
    preserveOptionValueSyntax(command);
    reportParseErrors(command, async (error, cmd) => {
      await currentWorkbench();
      throw legacyParseError(error, cmd);
    });
  }
}

/**
 * Check migration state, then evaluate in the internal child or supervise that child with a deadline.
 * Emit a PreToolUse denial on migration, evaluation or child failure.
 */
async function runGuard(evaluate: boolean) {
  const startedAt = Date.now();
  const { GUARD_DEADLINE_ENV, GUARD_TIMEOUT_MESSAGE, guardDeadline } = await import("../guard/budget");
  const deadline = guardDeadline(evaluate, startedAt);
  const { emitPreToolUseDeny } = await import("../hook-protocol/hook-io");
  try {
    await currentWorkbench();
  } catch {
    emitPreToolUseDeny("工作台迁移未完成，请恢复 forge sync。");
    return;
  }
  if (evaluate) {
    try {
      const { runGuardCli } = await import("../guard/evaluate");
      await runGuardCli(deadline);
    } catch {
      emitPreToolUseDeny("安全守卫异常，已阻止执行。");
    }
    return;
  }
  const { spawnSync } = await import("node:child_process");
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    emitPreToolUseDeny(GUARD_TIMEOUT_MESSAGE);
    return;
  }
  const child = spawnSync(process.execPath, [process.argv[1], "guard", "--evaluate"], {
    stdio: ["inherit", "pipe", "pipe"],
    env: { ...process.env, [GUARD_DEADLINE_ENV]: String(deadline) },
    timeout: remaining,
    killSignal: "SIGKILL",
  });
  if (child.error || child.status !== 0) {
    emitPreToolUseDeny(GUARD_TIMEOUT_MESSAGE);
  } else {
    process.stdout.write(child.stdout);
  }
}

/**
 * Attach verification, delivery, Git, credential and hook commands. Handler modules load
 * when their actions run so help and command registration need no workbench access.
 */
export function registerToolCommands(program: Command) {
  registerVerifyCommand(program);
  registerShipCommands(program);
  registerGitCommands(program);

  const dbcred = program
    .command("dbcred <env>")
    .description("Print credentials for a configured database")
    .option("--ro", "Use read-only credentials (default)")
    .option("--rw", "Use read-write credentials")
    .addOption(new Option("--runbook <id>").hideHelp())
    .addOption(new Option("--session <id>").hideHelp())
    .action(
      async (env: string, options: { ro?: boolean; rw?: boolean; runbook?: string; session?: string }) => {
        const root = await currentWorkbench();
        const { runDbCredCli } = await import("../guard/dbcred");
        runDbCredCli(root, env, options);
      },
    );
  preserveOptionValueSyntax(dbcred);
  reportParseErrors(dbcred, async () => {
    await currentWorkbench();
    const { reportDbCredFailure } = await import("../guard/dbcred");
    reportDbCredFailure();
  });

  program
    .command("cmdfmt")
    .description("Summarize a hook command from stdin")
    .option("--oneline", "Print a one-line summary")
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (options: { oneline?: boolean }, command: Command) => {
      await currentWorkbench();
      const { runCmdFmtCli } = await import("./cmdfmt");
      await runCmdFmtCli(options.oneline || command.args.includes("--oneline"));
    });

  program
    .command("ledger-hook")
    .description("Process a Codex ledger hook from stdin")
    .addOption(new Option("--refresh-audits").hideHelp())
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (options: { refreshAudits?: boolean }) => {
      await currentWorkbench();
      const { runLedgerHookCli } = await import("../hooks/ledger-hook");
      await runLedgerHookCli(options.refreshAudits);
    });

  let evaluate = false;
  const guard = program
    .command("guard")
    .description("Evaluate a Codex pre-tool hook from stdin")
    .addOption(new Option("--evaluate").hideHelp())
    .allowUnknownOption()
    .allowExcessArguments()
    .action((options: { evaluate?: boolean }) => runGuard(evaluate && Boolean(options.evaluate)));
  registerBreakGlassCommands(guard);
  const parseGuardOptions = guard.parseOptions.bind(guard);
  guard.parseOptions = (argv) => {
    // The parent launches the timed evaluation process. Only the original
    // internal invocation enters the evaluator directly.
    evaluate = argv[0] === "--evaluate";
    return parseGuardOptions(argv);
  };
}
