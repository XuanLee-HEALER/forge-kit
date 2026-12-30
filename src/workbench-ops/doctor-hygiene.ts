import type { Ledger } from "../ledger/store";
import { resolveVerificationForRepo, type resolveInstanceSettings } from "../workbench/instance";

export interface VerificationHygiene {
  code:
    | "coarse_stage_timeout"
    | "unscoped_stage"
    | "missing_harness_for_required_evidence"
    | "recent_slow_or_timeout_stage";
  repo: string;
  stage?: string;
  reason: string;
  suggestion: string;
}

/** Find actionable configuration warnings using effective repository settings. */
export function configurationHygiene(
  config: ReturnType<typeof resolveInstanceSettings>,
): VerificationHygiene[] {
  const warnings: VerificationHygiene[] = [];
  for (const repo of config.repos) {
    const defaults = resolveVerificationForRepo(config, repo);
    const plans = [
      defaults,
      ...Object.keys(defaults.profiles).map((profile) => resolveVerificationForRepo(config, repo, profile)),
    ];
    if (
      plans.some(
        (plan) =>
          plan.timeout_ms >= 600000 &&
          plan.stages.length >= 2 &&
          plan.stages.every((id) => config.stages.get(id)!.value.timeout_ms === undefined),
      )
    ) {
      warnings.push({
        code: "coarse_stage_timeout",
        repo,
        reason: "Multiple verification stages share a timeout of at least 600000 ms.",
        suggestion: "Set extensions.stages.<id>.timeout_ms from measured stage runtimes.",
      });
    }
    const stages = new Set(plans.flatMap((plan) => plan.stages));
    for (const stage of stages) {
      const value = config.stages.get(stage)!.value;
      if (!value.when_globs && !value.exclude_globs) {
        warnings.push({
          code: "unscoped_stage",
          repo,
          stage,
          reason: "Stage has neither when_globs nor exclude_globs.",
          suggestion: "Measure affected test selection and declare applicable stage glob filters.",
        });
      }
    }
    if (
      defaults.required_evidence.length &&
      ![...config.harnesses.values()].some(({ value }) => value.repos.includes(repo))
    ) {
      warnings.push({
        code: "missing_harness_for_required_evidence",
        repo,
        reason: "Required evidence has no declared shared verification harness.",
        suggestion:
          "Declare a shared setup, stage and teardown harness using forge instance contract harnesses.",
      });
    }
  }
  return warnings;
}

/** Scan a bounded recent receipt window and attribute slowness only to actual stages. */
export function recentVerificationHygiene(ledger: Ledger): VerificationHygiene[] {
  const rows = ledger.db
    .query<{ repo: string; payload_json: string }, []>(
      `SELECT repo, payload_json FROM events WHERE event_type='EVIDENCE_CAPTURED'
    AND actor='tool' AND repo IS NOT NULL AND json_valid(payload_json)
    AND json_extract(payload_json,'$.source')='tool' AND json_extract(payload_json,'$.kind')='verify'
    ORDER BY id DESC LIMIT 50`,
    )
    .all();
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
