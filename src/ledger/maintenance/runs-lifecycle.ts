import { loadRunsCleanup } from "../../workbench/instance-runs-cleanup";
import type { LedgerReader, TaskRecord } from "../base/types";
import { cleanupRuns, measureRuns } from "./heavy-runs";
import { MiB } from "./runs-scan";

function report(result: ReturnType<typeof cleanupRuns>) {
  if (result.reason) return;
  console.error(
    `Runs cleanup reclaimed ${result.deleted_bytes} bytes${result.failed.length || result.uncertain_paths?.length ? ` (warning: ${result.failed.length} failed paths, ${result.uncertain_paths?.length ?? 0} uncertain activity scopes)` : ""}`,
  );
}

/** Cleanup runs only for the successfully closed task, with errors isolated from its receipt. */
export function cleanupAfterClose(ledger: LedgerReader, task: TaskRecord) {
  try {
    const policy = loadRunsCleanup(ledger.workbenchRoot);
    if (!policy.triggers.includes("on_close")) return;
    report(cleanupRuns(ledger, "close", true, [task.task_id], task, policy));
  } catch {
    console.error("Warning: on_close runs cleanup failed safely");
  }
}

/** Check the threshold once before a verification run; incomplete measurement never authorizes deletion. */
export function cleanupBeforeVerify(ledger: LedgerReader, inputPaths: readonly string[] = []) {
  try {
    const policy = loadRunsCleanup(ledger.workbenchRoot);
    if (!policy.triggers.includes("before_verify") && !policy.triggers.includes("size_threshold")) return;
    const size = measureRuns(ledger, true);
    if (size.failed.length) throw new Error("Incomplete size measurement");
    if (size.total > policy.warn_total_mb * MiB)
      report(cleanupRuns(ledger, "verify", true, undefined, undefined, policy, inputPaths));
  } catch {
    console.error("Warning: pre-verification runs cleanup failed safely");
  }
}
