import { isAbsolute, join } from "node:path";
import { interpreterScript } from "../command-analysis/action-program";
import { matchesGlob } from "../shared/path";
import {
  verificationDirectory,
  type resolveInstance,
  type resolveVerificationForRepo,
} from "../workbench/instance";

type Config = ReturnType<typeof resolveInstance>;
type Settings = ReturnType<typeof resolveVerificationForRepo>;

export interface SelectionContext {
  root: string;
  repo: string;
  settings: Settings;
  version?: 1 | 2;
  environment?: string;
}

/** Match one changed path independently against inclusion and exclusion rules. */
function matchesStagePath(stage: { when_globs?: string[]; exclude_globs?: string[] }, path: string) {
  const match = (glob: string) => matchesGlob(path, glob, true, { posixPath: true, matchNewlines: true });
  return (!stage.when_globs || stage.when_globs.some(match)) && !stage.exclude_globs?.some(match);
}

/** Match changed paths independently against inclusion and exclusion rules. */
export function stagePathMatches(
  stage: { when_globs?: string[]; exclude_globs?: string[] },
  paths: readonly string[],
) {
  return paths.some((path) => matchesStagePath(stage, path));
}

type InputImpact = { paths: readonly string[] };

/** Project declared and inferred action inputs into the target repository. */
function actionAffected(
  root: string,
  repo: string,
  config: Config,
  id: string,
  argv: string[],
  paths: readonly string[],
) {
  const action = config.actions.get(id)!.value;
  const directory = verificationDirectory(root, repo, action.cwd, config.repos);
  if (directory.target !== "checkout") return;
  const inputs = [...(action.inputs ?? [])];
  if (argv[0].includes("/")) inputs.push(argv[0]);
  const script = interpreterScript(argv);
  if (script) inputs.push(script);
  for (const input of inputs) {
    if (isAbsolute(input)) continue;
    const relative = join(directory.path, input);
    if (relative === ".") return { paths };
    if (relative.startsWith("../")) return { paths: [] };
    const matches = paths.filter(
      (path) => path === relative || relative.startsWith(path + "/") || path.startsWith(relative + "/"),
    );
    if (matches.length) return { paths: matches };
  }
}

/** Determine explicit action and parser input impact independently of stage filtering. */
function stageInputImpact(root: string, repo: string, config: Config, id: string, paths: readonly string[]) {
  const stage = config.stages.get(id)!.value;
  const action = config.actions.get(stage.action)!.value;
  return (
    actionAffected(root, repo, config, stage.action, [...action.argv, ...stage.options], paths) ||
    (stage.failure_parser
      ? actionAffected(
          root,
          repo,
          config,
          stage.failure_parser,
          config.actions.get(stage.failure_parser)!.value.argv,
          paths,
        )
      : undefined)
  );
}

/** Determine explicit action and parser input impact independently of stage filtering. */
export function stageInputsAffected(
  root: string,
  repo: string,
  config: Config,
  id: string,
  paths: readonly string[],
) {
  return !!stageInputImpact(root, repo, config, id, paths);
}

/** Preparation inputs affect every stage using the preparation plan; unknown inputs prevent inheritance. */
function preparationImpact(
  root: string,
  repo: string,
  config: Config,
  settings: Settings,
  paths: readonly string[],
  conservative = false,
) {
  for (const id of settings.prepare) {
    const action = config.actions.get(id)!.value;
    if (
      conservative &&
      !action.inputs?.length &&
      !interpreterScript(action.argv) &&
      (!action.argv[0].includes("/") || isAbsolute(action.argv[0]))
    )
      return { paths: [] };
    const impact = actionAffected(root, repo, config, id, action.argv, paths);
    if (impact) return impact;
  }
}

/** Check the applicable preparation input impact. */
export function preparationAffected(
  root: string,
  repo: string,
  config: Config,
  settings: Settings,
  paths: readonly string[],
  conservative = false,
) {
  return !!preparationImpact(root, repo, config, settings, paths, conservative);
}

export type VerificationInputImpact = InputImpact & { id?: string; unconditional?: true };

/** Check whether a selected closure lacks finite path filters or has affected inputs across commits. */
export function verificationInputImpact(
  root: string,
  repo: string,
  config: Config,
  settings: Settings,
  closure: readonly string[],
  paths: readonly string[],
  environment = settings.environment,
): VerificationInputImpact | undefined {
  for (const id of closure) {
    const stage = config.stages.get(id)!.value;
    if (!stage.when_globs?.length && !stage.exclude_globs?.length)
      return { id, unconditional: true, paths: [] } satisfies VerificationInputImpact;
    const matches = paths.filter((path) => matchesStagePath(stage, path));
    if (matches.length) return { id, paths: matches };
    const impact = stageInputImpact(root, repo, config, id, paths);
    if (impact) return { id, ...impact };
  }
  return environment === "isolated"
    ? preparationImpact(root, repo, config, settings, paths, true)
    : undefined;
}

/** Preserve the boolean input-impact contract for existing callers. */
export function affectedVerificationInputs(...args: Parameters<typeof verificationInputImpact>) {
  return !!verificationInputImpact(...args);
}

/** Determine the relative stage impact of collaboration drift, including downstream causal dependencies. */
export function driftStageImpact(
  root: string,
  repo: string,
  config: Config,
  settings: Settings,
  paths: readonly string[],
) {
  const stages = [...new Set(settings.stages)];
  const impacted = new Set<string>();
  if (paths.length) {
    const prepared =
      settings.environment === "isolated" && preparationAffected(root, repo, config, settings, paths);
    for (const id of stages) {
      if (
        prepared ||
        stagePathMatches(config.stages.get(id)!.value, paths) ||
        stageInputsAffected(root, repo, config, id, paths)
      )
        impacted.add(id);
    }
    let previous: number;
    do {
      previous = impacted.size;
      for (const id of stages) {
        if (config.stages.get(id)!.value.depends_on?.some((dependency) => impacted.has(dependency)))
          impacted.add(id);
      }
    } while (previous !== impacted.size);
  }
  return {
    affected_stages: stages.filter((id) => impacted.has(id)),
    unaffected_stages: stages.filter((id) => !impacted.has(id)),
  };
}
