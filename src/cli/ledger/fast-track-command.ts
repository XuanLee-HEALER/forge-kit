import { Command } from "commander";
import { preserveLeadingOperands, preserveOptionValueSyntax } from "../../cli-base/cli-options";
import { fastTrackCommands } from "./commands-fast-track";
import { fastTrackStatus, prepareFastTrack, revokeFastTrack } from "../../ledger/delivery/fast-track";
import type { Ledger } from "../../ledger/store";

/** Parse with the CLI declarations and return the action result. Commander propagates parse and help exits. */
export function fastTrackCommand(ledger: Ledger, args: string[]) {
  const program = new Command("fast-track")
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  const { prepare, status, revoke } = fastTrackCommands(program);
  let result:
    | ReturnType<typeof prepareFastTrack>
    | ReturnType<typeof fastTrackStatus>
    | ReturnType<typeof revokeFastTrack>
    | undefined;
  preserveLeadingOperands(preserveOptionValueSyntax(prepare), 1).action((id, options) => {
    result = prepareFastTrack(ledger, id, options);
  });
  preserveOptionValueSyntax(status).action((id, options) => {
    result = fastTrackStatus(ledger, id, options.task);
  });
  preserveLeadingOperands(preserveOptionValueSyntax(revoke), 1).action((id, options) => {
    result = revokeFastTrack(ledger, id, options.reason);
  });
  program.parse(args, { from: "user" });
  if (result === undefined)
    throw new Error("Expected prepare, status or revoke; approval requires a human prompt");
  return result;
}
