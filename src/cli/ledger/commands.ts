import type { Command } from "commander";
import { currentWorkbench } from "../../cli-base/cli-options";
import { ledgerUsage } from "./command-help";

import { registerPhaseCommands } from "./commands-phase";
import { parserErrors } from "./command-context";
import {
  registerTaskCommands,
  registerEvidenceCommands,
  registerQueryCommands,
  registerInspectionCommands,
} from "./commands-tasks";
import {
  registerAdvanceCommands,
  registerHandoffCommands,
  registerRunbookCommands,
  registerReleaseCommands,
  registerFastTrackCommands,
  registerWaiverCommands,
} from "./commands-delivery";

/** Build the ledger command tree in stable help order without opening the workbench. */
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
  registerPhaseCommands(ledger);
  registerAdvanceCommands(ledger);
  registerQueryCommands(ledger);
  registerInspectionCommands(ledger);
  registerHandoffCommands(ledger);
  registerRunbookCommands(ledger);
  registerReleaseCommands(ledger);
  registerFastTrackCommands(ledger);
  registerWaiverCommands(ledger);
  registerWaiverCommands(program);
}
