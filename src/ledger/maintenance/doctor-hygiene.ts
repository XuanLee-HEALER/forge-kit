import { recentToolVerificationEvents } from "../domain-queries/task-history";
import type { LedgerReader } from "../base/types";
import type { VerificationHygiene } from "../../workbench/doctor-hygiene";

/** Scan a bounded recent receipt window and attribute slowness only to actual stages. */
export function recentVerificationHygiene(ledger: Pick<LedgerReader, "db">): VerificationHygiene[] {
  const rows = recentToolVerificationEvents(ledger.db);
  const warnings = new Map<string, VerificationHygiene>();
  for (const { repo, payload_json } of rows) {
    const stages = JSON.parse(payload_json)?.meta?.stages;
    if (!Array.isArray(stages)) continue;
    for (const result of stages) {
      if (
        typeof result?.stage !== "string" ||
        !result.stage ||
        result.reused ||
        typeof result.exit_code !== "number"
      )
        continue;
      const timeout =
        typeof result.termination === "string" &&
        (result.termination === "timeout" ||
          /^Verification(?: output drain| supervisor)? timed out after \d+ ms/.test(result.termination));
      const slow = Number.isInteger(result.duration_ms) && result.duration_ms >= 300000;
      if (!timeout && !slow) continue;
      const key = JSON.stringify([repo, result.stage]);
      if (!warnings.has(key))
        warnings.set(key, {
          code: "recent_slow_or_timeout_stage",
          repo,
          stage: result.stage,
          reason: timeout
            ? "Stage timed out in a recent verification receipt."
            : `Stage took ${result.duration_ms} ms in a recent verification receipt.`,
          suggestion: "Inspect the stage log and split slow tests or calibrate its timeout_ms.",
        });
    }
  }
  return [...warnings.values()];
}
