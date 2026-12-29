import { isAbsolute, join } from "node:path";
import { interpreterScript } from "../../command-analysis/action-program";
import { validFixtureName } from "../../shared/fixture-name";
import { matchesGlob } from "../../shared/path";
import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import {
  verificationDirectory,
  type resolveInstance,
  type resolveVerificationForRepo,
} from "../../workbench/instance";

type Config = ReturnType<typeof resolveInstance>;
type Settings = ReturnType<typeof resolveVerificationForRepo>;

/** Compare complete canonical fixture proofs, rejecting malformed entries. */
export function sameFixtures(a: FullVerificationMeta, b: FullVerificationMeta) {
  const entries = (value: FullVerificationMeta["fixture_sha256"]) => {
    if (value === undefined) return [];
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid fixture proof");
    const pairs = Object.entries(value).sort();
    if (
      pairs.some(
        ([key, digest]) =>
          !validFixtureName(key) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest),
      )
    )
      throw new Error("Invalid fixture proof");
    return pairs;
  };
  return JSON.stringify(entries(a.fixture_sha256)) === JSON.stringify(entries(b.fixture_sha256));
}

/** Check the selected closure and its action inputs against changed paths. */
export function affectedVerificationInputs(
  root: string,
  repo: string,
  config: Config,
  settings: Settings,
  closure: readonly string[],
  paths: readonly string[],
) {
  const actions: [string, string[]][] = [];
  for (const stageId of closure) {
    const stage = config.stages.get(stageId)!.value;
    if (
      !stage.when_globs?.length ||
      stage.when_globs.some((glob) =>
        paths.some((path) => matchesGlob(path, glob, true, { posixPath: true, matchNewlines: true })),
      )
    )
      return true;
    actions.push([stage.action, [...config.actions.get(stage.action)!.value.argv, ...stage.options]]);
    if (stage.failure_parser)
      actions.push([stage.failure_parser, config.actions.get(stage.failure_parser)!.value.argv]);
  }
  for (const id of settings.prepare) {
    const action = config.actions.get(id)!.value;
    if (
      !action.inputs?.length &&
      !interpreterScript(action.argv) &&
      (!action.argv[0].includes("/") || isAbsolute(action.argv[0]))
    )
      return true;
    actions.push([id, action.argv]);
  }
  for (const [actionId, argv] of actions) {
    const action = config.actions.get(actionId)!.value;
    const directory = verificationDirectory(root, repo, action.cwd, config.repos);
    if (directory.target !== "checkout") continue;
    const inputs = [...(action.inputs ?? [])];
    if (argv[0].includes("/")) inputs.push(argv[0]);
    const script = interpreterScript(argv);
    if (script) inputs.push(script);
    for (const input of inputs) {
      if (isAbsolute(input)) continue;
      const relative = join(directory.path, input);
      if (relative === "." || relative.startsWith("../")) return true;
      if (
        paths.some(
          (path) => path === relative || relative.startsWith(path + "/") || path.startsWith(relative + "/"),
        )
      )
        return true;
    }
  }
  return false;
}

/** Check the fixture proof for each selected stage and applicable preparation action. */
export function requiredFixtures(
  config: Config,
  settings: Settings,
  meta: FullVerificationMeta,
  selected: readonly string[],
) {
  const required = new Set<string>();
  const actions = [...(meta.environment === "isolated" ? settings.prepare : [])];
  for (const id of selected) {
    const stage = config.stages.get(id)!.value;
    for (const name of stage.required_fixture_env ?? []) required.add(name);
    actions.push(stage.action);
  }
  for (const id of actions)
    for (const name of config.actions.get(id)!.value.required_fixture_env ?? []) required.add(name);
  return [...required].every((name) => Object.hasOwn(meta.fixture_sha256 ?? {}, name));
}
