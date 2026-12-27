import type { Command } from "commander";
import { collectOption } from "../../cli-base/cli-options";
import type { PhaseProjection } from "../../ledger/phase/phase-types";
import { ledgerExists, parserErrors, requireId, taskLeaf, withLedger } from "./command-context";

function printPhase(phase: PhaseProjection | undefined, json?: boolean) {
  if (json) {
    console.log(JSON.stringify(phase ?? null, null, 2));
    return;
  }
  if (!phase) {
    console.log("No phase enabled");
    return;
  }
  console.log(`Phase ${phase.current.phase_id} ${phase.current.status}: ${phase.current.title}`);
  for (const row of phase.history) console.log(`  ${row.phase_id} ${row.status}: ${row.title}`);
  for (const target of phase.targets) {
    console.log(
      `  ${target.repo}:${target.branch} review base ${target.effective_base_sha}${target.error ? ` (${target.error})` : ""}`,
    );
    for (const edge of target.chain)
      console.log(
        `    ${edge.phase_id} ${edge.checkpoint_sha} ${edge.valid ? "valid" : `invalid: ${edge.reason}`}`,
      );
  }
  for (const pivot of phase.pivots)
    console.log(
      `  Pivot ${pivot.from_phase_id} -> ${pivot.to_phase_id}: ${pivot.reason} (superseded decisions ${pivot.superseded_decision_seqs.length})`,
    );
}
function targetOptions(command: Command) {
  return command
    .option("--repo <repo>", "Select an attached repository with --branch")
    .option("--branch <branch>", "Select an exact attached branch with --repo")
    .option("--json", "Print the phase projection as JSON");
}
function descriptionOptions(command: Command) {
  return command
    .requiredOption("--title <text>", "Phase title")
    .option("--scope <text>", "Phase scope")
    .option("--exit-criteria <text>", "Repeat for each exit criterion", collectOption, []);
}
/** Register phase commands without opening the ledger until a subcommand executes. */
export function registerPhaseCommands(ledger: Command) {
  const phase = parserErrors(
    ledger
      .command("phase")
      .description("Start, checkpoint, pivot and inspect explicitly enabled task phases"),
  );
  descriptionOptions(targetOptions(taskLeaf(phase, "start", "Start a new active phase")))
    .requiredOption("--id <phase-id>", "Historically unique task phase ID: ASCII [A-Za-z0-9][A-Za-z0-9_-]*")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { startPhase } = await import("../../ledger/phase/phase-commands");
        printPhase(startPhase(db, requireId(taskId, "Expected task ID"), options), options.json);
      }),
    );
  targetOptions(
    taskLeaf(phase, "checkpoint", "Sign the active phase with passing review and verification witnesses"),
  )
    .option(
      "--id <phase-id>",
      "Current ACTIVE phase ID: ASCII [A-Za-z0-9][A-Za-z0-9_-]* (default: current phase)",
    )
    .requiredOption("--summary <text>")
    .option("--next <text>")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { checkpointPhase } = await import("../../ledger/phase/phase-commands");
        printPhase(checkpointPhase(db, requireId(taskId, "Expected task ID"), options), options.json);
      }),
    );
  descriptionOptions(targetOptions(taskLeaf(phase, "pivot", "Pivot to a new active phase")))
    .requiredOption("--to <phase-id>", "Historically unique task phase ID: ASCII [A-Za-z0-9][A-Za-z0-9_-]*")
    .requiredOption("--reason <text>")
    .option("--supersede-decision <seq>", "Invalidate an active decision; repeat for each", collectOption, [])
    .option("--invalidate-checkpoints", "Invalidate selected target checkpoint chains")
    .action((taskId, options) =>
      withLedger(async (db) => {
        const { pivotPhase } = await import("../../ledger/phase/phase-commands");
        printPhase(pivotPhase(db, requireId(taskId, "Expected task ID"), options), options.json);
      }),
    );
  for (const name of ["status", "list"]) {
    taskLeaf(phase, name, "Inspect the current phase, checkpoint chains and pivot history")
      .option("--json")
      .action(async (taskId, options) => {
        if (!(await ledgerExists())) throw new Error("No task ledger in this workbench");
        const id = requireId(taskId, "Expected task ID");
        await withLedger(async (db) => {
          if (!db.getTask(id)) throw new Error(`Task not found: ${id}`);
          const { projectPhase } = await import("../../ledger/phase/phase-projection");
          printPhase(projectPhase(db, id), options.json);
        }, true);
      });
  }
}
