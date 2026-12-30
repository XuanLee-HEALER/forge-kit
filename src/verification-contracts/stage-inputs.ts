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

/** Match each changed path independently against inclusion and exclusion rules. */
export function stagePathMatches(
  stage: { when_globs?: string[]; exclude_globs?: string[] },
  paths: readonly string[],
) {
  const match = (path: string, glob: string) =>
    matchesGlob(path, glob, true, { posixPath: true, matchNewlines: true });
  return paths.some(
    (path) =>
      (!stage.when_globs || stage.when_globs.some((glob) => match(path, glob))) &&
      !stage.exclude_globs?.some((glob) => match(path, glob)),
  );
}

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
  if (directory.target !== "checkout") return false;
  const inputs = [...(action.inputs ?? [])];
  if (argv[0].includes("/")) inputs.push(argv[0]);
  const script = interpreterScript(argv);
  if (script) inputs.push(script);
  return inputs.some((input) => {
    if (isAbsolute(input)) return false;
    const relative = join(directory.path, input);
    return (
      relative === "." ||
      relative.startsWith("../") ||
      paths.some(
        (path) => path === relative || relative.startsWith(path + "/") || path.startsWith(relative + "/"),
      )
    );
  });
}

/** Determine explicit action and parser input impact independently of stage filtering. */
export function stageInputsAffected(
  root: string,
  repo: string,
  config: Config,
  id: string,
  paths: readonly string[],
) {
  const stage = config.stages.get(id)!.value;
  const action = config.actions.get(stage.action)!.value;
  return (
    actionAffected(root, repo, config, stage.action, [...action.argv, ...stage.options], paths) ||
    (!!stage.failure_parser &&
      actionAffected(
        root,
        repo,
        config,
        stage.failure_parser,
        config.actions.get(stage.failure_parser)!.value.argv,
        paths,
      ))
  );
}

/** Preparation inputs affect every stage using the preparation plan; unknown inputs prevent inheritance. */
export function preparationAffected(
  root: string,
  repo: string,
  config: Config,
  settings: Settings,
  paths: readonly string[],
  conservative = false,
) {
  return settings.prepare.some((id) => {
    const action = config.actions.get(id)!.value;
    return (
      (conservative &&
        !action.inputs?.length &&
        !interpreterScript(action.argv) &&
        (!action.argv[0].includes("/") || isAbsolute(action.argv[0]))) ||
      actionAffected(root, repo, config, id, action.argv, paths)
    );
  });
}

/** Check whether a selected closure lacks finite path filters or has affected inputs across commits. */
export function affectedVerificationInputs(
  root: string,
  repo: string,
  config: Config,
  settings: Settings,
  closure: readonly string[],
  paths: readonly string[],
  environment = settings.environment,
) {
  return (
    closure.some((id) => {
      const stage = config.stages.get(id)!.value;
      // Without filters, a changed commit identity alone requires a fresh execution.
      return (
        (!stage.when_globs?.length && !stage.exclude_globs?.length) ||
        stagePathMatches(stage, paths) ||
        stageInputsAffected(root, repo, config, id, paths)
      );
    }) ||
    (environment === "isolated" && preparationAffected(root, repo, config, settings, paths, true))
  );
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
