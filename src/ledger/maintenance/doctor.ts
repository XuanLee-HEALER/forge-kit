import type { LedgerReader } from "../base/types";
import { verifyRead } from "../base/chain-check";
import { measureRuns, measuredRunsWarning } from "./runs-measurement";
import { recentVerificationHygiene } from "./doctor-hygiene";
import type { VerificationHygiene } from "../../workbench/doctor-hygiene";
import type { DoctorIssue } from "../../workbench/doctor-skills";

export type RunsDiagnostic = {
  total_bytes: number | null;
  heaviest_tasks: ReturnType<typeof measureRuns>["tasks"];
  incomplete: boolean;
};

export const unknownRuns = (): RunsDiagnostic => ({
  total_bytes: null,
  heaviest_tasks: [],
  incomplete: true,
});

/** Use the same measurement for CLI warnings and the health projection; preserve ledger errors. */
export function inspectLedger(
  ledger: Pick<LedgerReader, "workbenchRoot" | "db" | "getTask" | "getTaskEvents">,
  warnTotalMb: number,
  issues: DoctorIssue[],
  hygiene: VerificationHygiene[],
): RunsDiagnostic {
  let runs = unknownRuns();
  try {
    let warning: string | undefined;
    try {
      const measured = measureRuns(ledger);
      warning = measuredRunsWarning(measured, warnTotalMb);
      runs = {
        total_bytes: measured.total,
        heaviest_tasks: measured.tasks.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
        incomplete: measured.failed.length > 0,
      };
    } catch {
      warning = "Cannot measure .workbench/runs safely";
    }
    if (warning) issues.push({ level: "warn", check: "runs", message: warning });
    hygiene.push(...recentVerificationHygiene(ledger));
    for (const message of verifyRead(ledger).errors)
      issues.push({ level: "error", check: "ledger", message });
  } catch (e) {
    issues.push({ level: "error", check: "ledger", message: `Ledger check failed: ${String(e)}` });
  }
  return runs;
}
