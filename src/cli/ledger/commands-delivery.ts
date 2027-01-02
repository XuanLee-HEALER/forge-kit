import { notifyRex } from "../../rex/notify";
import type { Command } from "commander";
import {
  collectOption,
  currentWorkbench,
  legacyParseError,
  preserveLeadingOperands,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../../cli-base/cli-options";
import { commandHelp, runbookUsage, waiverUsage } from "./command-help";
import { fastTrackCommands, fastTrackHelp } from "./commands-fast-track";

import {
  withLedger,
  ledgerExists,
  requireId,
  printReleaseResult,
  parserErrors,
  leaf,
  taskLeaf,
  releaseLeaf,
} from "./command-context";

/** Bind evidence advancement to the current task ledger at action time. */
export function registerAdvanceCommands(ledger: Command) {
  taskLeaf(ledger, "advance", "Advance version-bound verification evidence after independent review")
    .usage(
      "<task_id> [--repo <repo>] [--branch <branch>] --from <sha> [--to <sha>] --kind <kind> [--kind <kind>...] --reason <text> [--check-seq <seq>] [--json]",
    )
    .option("--repo <repo>", "Select the attached repository")
    .option("--branch <branch>", "Select the attached branch")
    .requiredOption("--from <sha>", "Source commit")
    .option("--to <sha>", "Target commit (default: attached branch HEAD)")
    .requiredOption(
      "--kind <kind>",
      "verify, manual, fat, or an instance-configured version-bound verification kind (repeatable)",
      collectOption,
    )
    .requiredOption("--reason <text>", "Explain why the changes preserve the evidence conclusion")
    .option("--check-seq <seq>", "Verify the latest task event sequence before writing")
    .option("--json", "Print the written evidence advancement records as JSON")
    .addHelpText(
      "after",
      `
Source evidence requirements
  Use a passing exact-version receipt from the current freeze or a valid earlier
  advancement. verify requires a successful tool run with matching policy and
  stages. FAT acceptance applies to verification. Review, approvals, rollouts,
  deployment and delivery receipts cannot advance.

If rejected, inspect the failure and collect fresh exact-version evidence or
record the missing independent native review. Recheck the ledger before
retrying with --check-seq.

Example
  forge ledger advance example --repo . --from 1234567 --kind verify \\
    --reason "Updated user-facing documentation only" --json

A successful write returns an array of records with valid=true and
accepted=false. Readiness rechecks each proof. It marks accepted=true in
evidence_advancements when the proof fills a gate gap at its target.
  forge ledger readiness example --repo . --json
`,
    )
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { advanceEvidence } = await import("../../ledger/advance/advance");
        const { advancementText } = await import("../../ledger/advancement-facts/projection");
        const records = advanceEvidence(db, requireId(taskId, "Expected a task ID"), options);
        console.log(
          options.json ? JSON.stringify(records, null, 2) : records.map(advancementText).join("\n"),
        );
      }),
    );
}

/** Bind handoff and resume to the current workbench at action time. */
export function registerHandoffCommands(ledger: Command) {
  taskLeaf(ledger, "handoff", "Hand off a verified task for release")
    .usage(
      "<task_id> [--session-id <id>] [--sql <host>:<path>]... [--rollback <note>] [--notify-session <target> [--note <text>]] [--json]",
    )
    .option("--session-id <id>")
    .option("--sql <host:path>", "Repeat for each file", collectOption)
    .option("--rollback <note>")
    .option("--notify-session <target>", "Notify a live Rex session after committing the handoff")
    .option("--note <text>", "Fact data for the notification")
    .option("--json", "Print JSON receipt")
    .addHelpText(
      "after",
      "\n" +
        commandHelp.handoff +
        "\nWith --notify-session, verify the notification receipt separately from the committed handoff.",
    )
    .action(async (taskId, options) => {
      if (options.note !== undefined && options.notifySession === undefined)
        throw new Error("--note requires --notify-session");
      const automation = options.notifySession !== undefined ? await import("./rex-automation") : undefined;
      const root = automation?.automationRoot();
      return withLedger(async (db) => {
        const id = requireId(taskId, "Expected task ID");
        const { handoff } = await import("../../ledger/delivery/handoff");
        const { lifecycleSession } = await import("../../ledger/base/session");
        const result = handoff(
          db,
          id,
          options.sql ?? [],
          options.rollback,
          undefined,
          lifecycleSession(options.sessionId),
        );
        if (!automation || !root) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const notification = automation.consumeHandoff(
          db,
          root,
          id,
          options.notifySession,
          options.note,
          result.ledger_tip,
        );
        console.log(JSON.stringify({ ...result, notification }, null, 2));
        if (notification.status !== "dispatched") process.exitCode = 1;
      });
    });

  taskLeaf(ledger, "resume", "Resume a handed-off task")
    .usage("<task_id> [--reason <note>]")
    .option("--reason <note>")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { resume } = await import("../../ledger/delivery/handoff");
        const result = resume(db, requireId(taskId, "Expected task ID"), options.reason);
        console.log(JSON.stringify(result, null, 2));
      }),
    );
}

/** Register release planning and receipt actions with their operation-specific argument checks. */
export function registerRunbookCommands(ledger: Command) {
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
    .usage(`--title <text> [--id <rb-id>] [--task <id>]... [--repo <repo>]... <actions>
       forge ledger runbook create --exact --task <id> --title <text> [--id <rb-id>] <actions>`)
    .option("--id <rb-id>")
    .option("--task <task_id>", "Repeat for each linked task", collectOption)
    .option("--repo <repo>", "Repeat for each repository in this ordinary runbook wave", collectOption)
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

/** Attach release operations in help order and enforce the original ID requirements. */
export function registerReleaseCommands(ledger: Command) {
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
        const { createRelease } = await import("../../ledger/delivery/release");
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
      const { releaseStatus } = await import("../../ledger/delivery/release");
      printReleaseResult(releaseStatus(db, id));
    }, true);
  });

  releaseLeaf(release, "verify", "Check live PRs against their handoffs", false)
    .usage("<release_id>")
    .action((id) =>
      withLedger(async (db) => {
        const { verifyRelease } = await import("../../ledger/delivery/release");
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
        const { releaseRunbook } = await import("../../ledger/delivery/release");
        const result = releaseRunbook(db, requireId(id), options);
        printReleaseResult(result);
        if ("status" in result && result.status === "PENDING") notifyRex("blocked", "permission");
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
        const { observeRelease } = await import("../../ledger/delivery/release");
        printReleaseResult(observeRelease(db, id));
      }),
    );

  releaseLeaf(release, "complete", "Complete a release and close its tasks", true)
    .usage("<release_id> [--summary <text>]")
    .option("--summary <text>")
    .addHelpText("after", "\n" + commandHelp.release)
    .action((id, options) =>
      withLedger(async (db) => {
        const { completeRelease } = await import("../../ledger/delivery/release");
        printReleaseResult(completeRelease(db, requireId(id), options.summary));
      }),
    );

  leaf(release, "cancel [release_id] [extra...]", "Cancel a DRAFT or VERIFIED release")
    .usage("<release_id>")
    .allowUnknownOption()
    .action((id, extra) =>
      withLedger(async (db) => {
        const { cancelRelease } = await import("../../ledger/delivery/release");
        printReleaseResult(cancelRelease(db, requireId(id), extra));
      }),
    );
}

/** Register envelope operations while allowing status on a workbench without a ledger. */
export function registerFastTrackCommands(ledger: Command) {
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
      const { prepareFastTrack } = await import("../../ledger/delivery/fast-track");
      console.log(JSON.stringify(prepareFastTrack(db, id, options), null, 2));
      notifyRex("blocked", "permission");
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
      const { fastTrackStatus } = await import("../../ledger/delivery/fast-track");
      console.log(JSON.stringify(fastTrackStatus(db, id, options.task), null, 2));
    }, true);
  });
  preserveLeadingOperands(parserErrors(revoke, { checkEnvelope: true }), 1)
    .addHelpText("after", "\n" + fastTrackHelp)
    .action((id, options) =>
      withLedger(async (db) => {
        const { revokeFastTrack } = await import("../../ledger/delivery/fast-track");
        console.log(JSON.stringify(revokeFastTrack(db, id, options.reason), null, 2));
      }),
    );
}

/** Attach the same waiver interface to both supported command locations. */
export function registerWaiverCommands(parent: Command) {
  const waiver = parserErrors(
    parent
      .command("waiver")
      .description("Manage verification, evidence and review dispositions")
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

  leaf(waiver, "create", "Request a verification, evidence or review disposition")
    .usage(
      "--task <id> --repo <repo> --reason <text> (--review <seq> --revisit <text> [--disposition <type>] | --sha <head> (--stage <stage> [--baseline-log <path>] | --evidence <configured-kind>))",
    )
    .option("--task <id>")
    .option("--repo <repo>")
    .option("--review <seq>", "Sequence of the effective native blocked review")
    .option("--disposition <type>", "risk_waiver (L3, default) or wont_fix (L1/L2/L3)")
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
