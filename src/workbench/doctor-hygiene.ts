import { resolveVerificationForRepo, type resolveInstanceSettings } from "./instance";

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
