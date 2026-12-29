import { existsSync } from "node:fs";
import type { Command } from "commander";
import {
  currentWorkbench,
  legacyParseError,
  preserveLeadingOperands,
  preserveOptionValueSyntax,
  reportParseErrors,
} from "../../cli-base/cli-options";
import type { Ledger } from "../../ledger/store";
import type { TaskSpecState } from "../../ledger/base/types";

/** Preserve the historical unfrozen JSON shape until role review floors become effective. */
export function specStatus(spec: TaskSpecState) {
  return spec.freeze_seq === null ? { ...spec, review_floor_seq: undefined } : spec;
}

/** Open one action connection. Compatible task reads preserve the v7 schema until the next write. */
export async function withLedger<T>(
  handle: (ledger: Ledger) => T | Promise<T>,
  readonly: boolean | "compatible" = false,
) {
  const { findWorkbenchRoot } = await import("../../workbench/config");
  const { Ledger } = await import("../../ledger/store");
  const root = findWorkbenchRoot();
  if (readonly === "compatible" && (await ledgerExists())) {
    const { supportsTaskInspection, readLedgerSchemaVersion } = await import(
      "../../ledger/base/schema-version"
    );
    const reader = new Ledger(root, { readonly: true });
    try {
      if (supportsTaskInspection(readLedgerSchemaVersion(reader.db))) return await handle(reader);
    } finally {
      reader.closeDb();
    }
  }
  const ledger = new Ledger(root, { readonly: readonly === true });
  try {
    return await handle(ledger);
  } finally {
    ledger.closeDb();
  }
}

/** Probe the selected workbench without creating a database for read-only status commands. */
export async function ledgerExists() {
  const { findWorkbenchRoot } = await import("../../workbench/config");
  const { ledgerDbPath } = await import("../../ledger/base/types");
  return existsSync(ledgerDbPath(findWorkbenchRoot()));
}

/** Reject an absent operand with the diagnostic belonging to the active subcommand. */
export function requireId(id: string | undefined, message = "Expected release command and ID") {
  if (!id) throw new Error(message);
  return id;
}

/** Print the structured result before mapping a failed release check to exit status 1. */
export function printReleaseResult(result: unknown) {
  console.log(JSON.stringify(result, null, 2));
  if (result && typeof result === "object" && "ok" in result && !result.ok) process.exitCode = 1;
}

// Retain the existing rejection messages for positional counts and commands with
// specific usage errors, including on workbenches blocked by a pending migration.
export function parserErrors(
  command: Command,
  settings: {
    excessMessage?: string;
    releaseRequiresVerified?: boolean;
    ledgerRequired?: boolean;
    checkEnvelope?: boolean;
  } = {},
) {
  return reportParseErrors(preserveOptionValueSyntax(command, true), async (error) => {
    await currentWorkbench();
    if (command.name() === "ledger" && command.args[0])
      throw new Error("Unknown ledger command: " + command.args[0]);
    if (settings.ledgerRequired && !(await ledgerExists()))
      throw new Error("No task ledger in this workbench");
    const verified = settings.releaseRequiresVerified;
    if (verified !== undefined && command.args.length) {
      await withLedger(async (db) => {
        const { checkReleaseArguments } = await import("../../ledger/delivery/release");
        checkReleaseArguments(db, requireId(command.args[0]), verified);
      });
    }
    if (settings.checkEnvelope) {
      await withLedger(async (db) => {
        const { envelope } = await import("../../ledger/delivery/fast-track");
        // For early option errors Commander has populated the parent arguments only.
        envelope(db, requireId(command.args[0] ?? command.parent?.args[1], "Expected task or envelope ID"));
      });
    }
    if (error.code === "commander.excessArguments") {
      if (settings.excessMessage) throw new Error(settings.excessMessage);
      if (command.registeredArguments.length) {
        const extra = command.args[command.registeredArguments.length];
        throw new Error(`Unexpected argument '${extra}'. This command does not take positional arguments`);
      }
    }
    throw legacyParseError(error, command);
  });
}

/** Create a leaf whose surplus operands use the established CLI diagnostics. */
export function leaf(parent: Command, name: string, description: string, excessMessage?: string) {
  return parserErrors(parent.command(name).description(description).allowExcessArguments(false), {
    excessMessage,
  });
}

/** Keep the leading task ID separate from flags consumed by the action. */
export function taskLeaf(ledger: Command, name: string, description: string, excessMessage?: string) {
  return preserveLeadingOperands(leaf(ledger, name + " [task_id]", description, excessMessage), 1);
}

/** Validate the release ID and its required state before reporting argument errors. */
export function releaseLeaf(
  release: Command,
  name: string,
  description: string,
  releaseRequiresVerified: boolean,
) {
  const command = release
    .command(name + " [release_id]")
    .description(description)
    .allowExcessArguments(false);
  return preserveLeadingOperands(parserErrors(command, { releaseRequiresVerified }), 1);
}
