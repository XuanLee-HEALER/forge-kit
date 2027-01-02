import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { lifecycleSession } from "../ledger/base/session";
import { ledgerDbPath } from "../ledger/base/types";
import { findWorkbenchRoot } from "../workbench/config";
import { localWorkbenchDirectory } from "./paths";
import { resolveNotifyTarget } from "./notify-target";
import { localRexServer } from "./process";
import { parseRexObject, runRex, type RexResult } from "./process-cli";
import { sameProcess, sourceCodexAncestry } from "./process-identity";
import {
  confirmTarget,
  object,
  safeBlockId,
  validTerminalObservation,
  type BlockRow,
} from "./session-target";
import { readSessions, type SessionRecord } from "./sessions";
import { confirmedTerminalSource, sourceSelector } from "./source-identity";

/** Accept only canonical paths whose existing components are locally owned and not writable by others. */
export function trustedEntry(path: string, directory: boolean, missing = false): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return missing;
  return (
    (directory ? info.isDirectory() : info.isFile() && info.nlink === 1) &&
    info.uid === process.getuid?.() &&
    !(info.mode & 0o022) &&
    realpathSync.native(path) === path
  );
}

/** Bind automation to the actual caller workbench, without allowing environment overrides to select another. */
export function automationRoot(): string {
  const local = localWorkbenchDirectory(process.cwd());
  if (!local || local.root !== findWorkbenchRoot()) throw new Error("Invalid Rex workbench");
  const root = local.root;
  const bench = join(root, ".workbench");
  if (
    !trustedEntry(root, true) ||
    !trustedEntry(bench, true) ||
    !["workbench.yaml", "kit-lock.json"].some((name) => trustedEntry(join(bench, name), false)) ||
    !["workbench.yaml", "kit-lock.json"].every((name) => trustedEntry(join(bench, name), false, true)) ||
    !trustedEntry(join(bench, "ledger"), true, true) ||
    !["", "-wal", "-shm", "-journal"].every((suffix) =>
      trustedEntry(ledgerDbPath(root) + suffix, false, true),
    )
  )
    throw new Error("Unsafe Rex workbench");
  return root;
}

/** Every new automation call has a bounded deadline and explicit local client selection. */
export function queryRex(args: string[], deadline: number) {
  return runRex(["--autostart=false", ...args], deadline - Date.now());
}

type BlockListing = { rows: BlockRow[] } | { status: Exclude<RexResult["status"], "ok"> | "invalid" };

export function blockRows(selector: string, deadline: number): BlockListing {
  const result = queryRex(["-s", selector, "block", "list", "--json"], deadline);
  if (result.status !== "ok") return { status: result.status };
  const listing = parseRexObject(result);
  if (!Array.isArray(listing?.blocks)) return { status: "invalid" };
  const rows: BlockRow[] = [];
  for (const value of listing.blocks) {
    const row = object(value);
    if (!row || !safeBlockId(row.block_id) || rows.some((prior) => prior.block_id === row.block_id))
      return { status: "invalid" };
    rows.push({ ...row, block_id: row.block_id });
  }
  return { rows };
}

export function sameWorkbench(record: SessionRecord, root: string): boolean {
  return (
    record.workbench_root === root &&
    localWorkbenchDirectory(record.workbench_root)?.cwd === root &&
    localWorkbenchDirectory(record.cwd)?.root === root &&
    localWorkbenchDirectory(record.cwd)?.cwd === record.cwd
  );
}

export type Source = { block: string; selector: string; sessionId: string | null; rows: BlockRow[] };
type SourceResult = { source: Source } | { status: "unavailable" | "failed"; detail: string };

/** Require an explicit, locally authenticated Rex block and the live registered source session. */
export function automationSource(root: string, deadline: number): SourceResult {
  const block = process.env.REX_BLOCK;
  if (!safeBlockId(block) || !localRexServer())
    return { status: "unavailable", detail: "No local Rex block" };
  const result = queryRex(["whoami", "--json"], deadline);
  if (result.status === "no_cli" || result.status === "failed")
    return { status: "unavailable", detail: "Rex CLI or client unavailable" };
  if (result.status === "timeout") return { status: "failed", detail: "Rex source identity query timed out" };
  const selector = sourceSelector(parseRexObject(result), block);
  if (!selector) return { status: "failed", detail: "Source identity unavailable" };

  const listing = blockRows(selector, deadline);
  if (!("rows" in listing)) {
    if (listing.status === "timeout")
      return { status: "failed", detail: "Rex source block listing timed out" };
    if (listing.status === "no_cli") return { status: "unavailable", detail: "Rex CLI unavailable" };
    return { status: "failed", detail: "Source block listing could not be confirmed" };
  }
  const { rows } = listing;
  const sessionId = lifecycleSession();
  const ancestry = sourceCodexAncestry(Math.min(1500, deadline - Date.now()), true);
  const terminal = confirmedTerminalSource(ancestry, block, selector, root, deadline);
  const identity = ancestry.root ?? terminal?.identity ?? ancestry.detachedCandidate;
  const detached = !ancestry.root && !terminal && !!ancestry.detachedCandidate;
  const matching = readSessions().filter(
    (row) =>
      (detached || row.block_id === block) &&
      row.process &&
      (detached || !sessionId || row.session_id === sessionId) &&
      sameWorkbench(row, root) &&
      identity &&
      sameProcess(row.process, identity),
  );
  const record = matching[0];
  if (!rows?.some((row) => row.block_id === block))
    return { status: "failed", detail: "Source block could not be confirmed" };
  if (
    matching.length === 1 &&
    (!detached || (!!sessionId && record.session_id === sessionId && record.block_id === block)) &&
    record.process &&
    confirmTarget({ block, selector, identity: record.process }, root, deadline, { directChild: !!terminal })
  )
    return { source: { block, selector, sessionId: record.session_id, rows } };

  // A terminal caller may start a new relay from a shell. Reuse the existing
  // caller-to-terminal ancestry proof, and independently check its workbench.
  if (
    !sessionId &&
    !ancestry.root &&
    !ancestry.terminalCandidate &&
    !ancestry.detachedCandidate &&
    !ancestry.daemon &&
    resolveNotifyTarget()
  ) {
    const observed = parseRexObject(
      queryRex(["-s", selector, "block", "call", "-b", block, "process"], deadline),
    );
    if (
      observed &&
      validTerminalObservation(observed) &&
      observed.last_exit == null &&
      localWorkbenchDirectory(object(observed.foreground)?.cwd)?.root === root
    )
      return { source: { block, selector, sessionId: null, rows } };
  }
  return {
    status: "failed",
    detail:
      Date.now() >= deadline
        ? "Rex source session verification timed out"
        : "Source session could not be confirmed",
  };
}
