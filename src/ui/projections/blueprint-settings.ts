import { existsSync } from "node:fs";
import { join } from "node:path";
import type { resolveInstanceSettings } from "../../workbench/instance";
import { resolveVerificationForRepo, effectiveStageTimeout } from "../../workbench/instance-verification";
import { loadModelsConfig } from "../../workbench/models-config";
import { loadShipPolicy } from "../../workbench/ship-policy";
import type { Effective } from "../../workbench/instance-config";

type Settings = ReturnType<typeof resolveInstanceSettings>;

export function blueprintRepos(settings: Settings) {
  return settings.repos.map((repo) => {
    const selection = resolveVerificationForRepo(settings, repo);
    const ids = [
      ...new Set([...selection.stages, ...Object.values(selection.profiles).flatMap((p) => p.stages)]),
    ];
    return {
      repo,
      verification: {
        stages: ids.map((id) => {
          const { value } = settings.stages.get(id)!;
          return {
            id,
            depends_on: value.depends_on ?? [],
            when_globs: value.when_globs ?? [],
            exclude_globs: value.exclude_globs ?? [],
            timeout_ms: effectiveStageTimeout(value, selection),
            flaky_retries: value.flaky_retries ?? 0,
            always: value.always ?? false,
          };
        }),
        profiles: selection.profiles,
        required_profiles: selection.required_profiles,
      },
    };
  });
}

type Extension = { status: "configured" | "default"; value: unknown };
function extension(configured: boolean, value: unknown): Extension {
  return { status: configured ? "configured" : "default", value };
}
function effective(item?: Effective<unknown>) {
  return extension(!!item && item.source !== "core", item?.value ?? null);
}

/** Project declarations and policy fields, excluding executable arguments and environment contents. */
export function blueprintExtensions(root: string, settings: Settings): Record<string, Extension> {
  const scoped = <T>(setting: {
    configured: boolean;
    default: Effective<T>;
    repos: Map<string, Effective<T>>;
  }) =>
    extension(setting.configured, {
      default: setting.default.value,
      repos: Object.fromEntries([...setting.repos].map(([repo, item]) => [repo, item.value])),
    });
  return {
    engineering: scoped(settings.engineering),
    security: scoped(settings.security),
    harnesses: extension(
      settings.harnesses.size > 0,
      [...settings.harnesses.values()].map(({ id, value }) => ({
        id,
        repos: value.repos,
        description: value.description,
        entrypoint: value.entrypoint,
        lifecycle: Object.keys(value.lifecycle),
        drift_policy: value.drift_policy,
        cleanup_guarantee: value.cleanup_guarantee,
        docs: value.docs,
      })),
    ),
    runs_cleanup: effective(settings.runsCleanup),
    runtime: extension(
      settings.runtime.size > 0,
      Object.fromEntries(
        [...settings.runtime].map(([id, binding]) => [
          id,
          {
            action: binding.action,
            read_only_guarantee: binding.read_only_guarantee,
            timeout_ms: binding.timeout_ms,
            max_bytes: binding.max_bytes,
            max_lines: binding.max_lines,
          },
        ]),
      ),
    ),
    models: extension(
      existsSync(process.env.FORGE_MODELS_TOML || join(root, ".workbench/models.toml")),
      loadModelsConfig(root),
    ),
    commit_policy: effective(settings.commitPolicy),
    pr_template: effective(settings.prTemplate),
    ship_policy: extension(true, loadShipPolicy(root).policy),
    verification: effective(settings.verification),
    delivery: effective(settings.delivery),
    review: effective(settings.review),
    failure_parser: extension(
      [...settings.stages.values()].some(({ value }) => !!value.failure_parser),
      [...settings.stages.values()].flatMap(({ id, value }) =>
        value.failure_parser ? [{ stage: id, action: value.failure_parser }] : [],
      ),
    ),
    skill_addenda: extension(settings.skillSources.size > 0, [...settings.skillSources.keys()]),
    tech_stack: extension(
      settings.techStack.size > 0,
      Object.fromEntries([...settings.techStack].map(([repo, item]) => [repo, item.value])),
    ),
  };
}
