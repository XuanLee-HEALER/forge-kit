import { constants } from "node:fs";
import { accessSync, realpathSync, statSync, resolveProgram } from "../shared/read-observer";
import { basename, delimiter, isAbsolute, join, normalize, relative } from "node:path";
import {
  checkRuntimeRecursion,
  decodeRuntime,
  RuntimeConfigError,
  type RuntimeBinding,
} from "./runtime-config";
import {
  failureParserCommandIssue,
  failureParserProgram,
  failureParserScript,
} from "../command-analysis/failure-parser-command";
import { localPath, relativePath } from "../shared/local-files";
import {
  instanceId,
  known,
  readInstanceConfig,
  record,
  str,
  strings,
  type Effective,
} from "./instance-config";
import { isProjectVerification, projectDirectory, repositoryGlob } from "./instance-verification";
import { isPathWithin } from "../shared/fs-safe";
import { validFixtureName } from "../shared/fixture-name";

export interface Action {
  argv: string[];
  cwd: string;
  purpose: string;
  inputs?: string[];
  required_fixture_env?: string[];
}
export interface Stage {
  action: string;
  options: string[];
  observe?: string;
  failure_parser?: string;
  when_globs?: string[];
  exclude_globs?: string[];
  depends_on?: string[];
  always?: boolean;
  flaky_retries?: number;
  timeout_ms?: number;
  required_fixture_env?: string[];
}
export const deliveryPurposes = new Set([
  "deliver",
  "delivery",
  "deploy",
  "deployment",
  "ship",
  "release",
  "prod-write",
]);

/** A projected action's declared relative paths may exist only at the selected commit. */
function projectAction(action: Pick<Action, "cwd" | "purpose">, repos: string[]) {
  return (
    isProjectVerification(action, repos) ||
    (action.purpose === "parse" && projectDirectory(action.cwd, repos) !== undefined)
  );
}

/** Preserve the existing executable diagnostic for a missing or non-executable file. */
function requireProgram(program: string, executable: string | null, path: string) {
  const mode = executable && statSync(executable, { throwIfNoEntry: false });
  if (!mode || !mode.isFile() || !(mode.mode & 0o111))
    throw new Error(`${path}.argv[0] is not executable: ${program}; install the program or correct its path`);
}

/** Check installed tools separately from declaration decoding and defer projected files to verify. */
export function diagnoseActionProgram(root: string, repos: string[], action: Action, path: string) {
  const { purpose, argv, cwd } = action;
  const parser = purpose === "parse";
  const project = projectAction(action, repos);
  if (project && !isAbsolute(argv[0]) && argv[0].includes("/")) return;
  // A prepare command may be found only in the candidate checkout through a relative PATH entry.
  if (
    project &&
    purpose === "prepare" &&
    !argv[0].includes("/") &&
    (process.env.PATH ?? "").split(delimiter).some((entry) => entry && !isAbsolute(entry))
  )
    return;
  const dir = project ? root : localPath(root, cwd);
  const executable = parser
    ? failureParserProgram(argv[0], dir)
    : resolveProgram(argv[0], { cwd: dir, PATH: process.env.PATH });
  requireProgram(argv[0], executable, path);
  if (parser && executable) {
    const target = realpathSync(executable);
    checkParserScript(dir, project, failureParserScript(argv, target), path);
    const issue = failureParserCommandIssue(argv, action.inputs, project ? undefined : dir, target);
    if (issue) throw new Error(path + ".argv " + issue + "; see forge instance contract failure_parser");
  }
}

/** Check a parser's statically identified relative script where it belongs. */
function checkParserScript(dir: string, project: boolean, script: string | undefined, path: string) {
  if (!script || isAbsolute(script)) return;
  if (project) {
    relativePath(script);
    return;
  }
  const file = localPath(dir, script);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile())
    throw new Error(`${path}.argv interpreter script is missing: ${script}`);
  accessSync(file, constants.R_OK);
}

/** Retain the new field's configuration location without exposing the local workbench root. */
function verificationField(path: string, name: string) {
  const config = path.lastIndexOf("/.workbench/workbench.yaml extensions.");
  const location = config < 0 ? path : path.slice(config + 1);
  return location + "." + name;
}

/** Reject empty, duplicate or inadmissible fixture names without exposing their values. */
function requiredFixtureEnv(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.length)
    throw new Error(path + " must be a nonempty array of fixture environment variable names");
  const seen = new Set<string>();
  return value.map((name: unknown, index) => {
    const field = `${path}[${index}]`;
    if (!validFixtureName(name))
      throw new Error(field + " must be a valid fixture environment variable name");
    if (seen.has(name)) throw new Error(field + " repeats a fixture environment variable name");
    seen.add(name);
    return name;
  });
}

/** Decode action declarations without probing external tools or consulting caller PATH. */
export function decodeAction(root: string, repos: string[], value: unknown, path: string): Action {
  const a = record(value, path);
  known(a, ["argv", "cwd", "purpose", "inputs", "required_fixture_env"], path);
  const argv = strings(a.argv, path + ".argv");
  const cwd = str(a.cwd === undefined ? "." : a.cwd, path + ".cwd");
  const purpose = str(a.purpose, path + ".purpose");
  const parser = purpose === "parse";
  const action: Action = { argv, cwd, purpose };
  const project = projectAction(action, repos);
  const dir = project ? root : localPath(root, cwd);
  if (!project && !statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`${path}.cwd directory missing: ${cwd}`);
  const program = argv[0];
  if (!isAbsolute(program) && program.includes("/")) {
    if (project) relativePath(program);
    else requireProgram(program, localPath(dir, program), path);
  } else if (isAbsolute(program) && isPathWithin(join(root, ".workbench"), program)) {
    requireProgram(program, localPath(root, relative(root, program)), path);
  }
  if (basename(argv[0]) === "forge" && ["instance", "verify", "ship"].includes(argv[1]))
    throw new Error(`${path}.argv recursively invokes a workflow; configure the underlying program`);
  if (parser) checkParserScript(dir, project, failureParserScript(argv), path);
  if (a.inputs !== undefined) {
    if (!Array.isArray(a.inputs)) throw new Error(path + ".inputs must be a list of relative files");
    action.inputs = a.inputs.map((value, index) => {
      const field = path + ".inputs[" + index + "]";
      const input = str(value, field);
      try {
        if (project) return relativePath(input);
        const path = localPath(dir, input),
          st = statSync(path);
        if (!st.isFile() || !(st.mode & 0o444)) throw new Error("Expected a readable regular file: " + path);
        accessSync(path, constants.R_OK);
      } catch (error) {
        throw new Error(field + ": " + String(error));
      }
      return normalize(input);
    });
    if (new Set(action.inputs).size !== action.inputs.length)
      throw new Error(path + ".inputs repeats a file");
  }
  if (Object.hasOwn(a, "required_fixture_env"))
    action.required_fixture_env = requiredFixtureEnv(
      a.required_fixture_env,
      verificationField(path, "required_fixture_env"),
    );
  if (parser) {
    const issue = failureParserCommandIssue(argv, action.inputs);
    if (issue) throw new Error(path + ".argv " + issue + "; see forge instance contract failure_parser");
  }
  return action;
}

/** Bind runtime references to read-only observe actions, using any previously decoded action. */
export function resolveRuntimeBindings(
  root: string,
  repos: string[],
  ext: Record<string, unknown>,
  decoded = new Map<string, Action>(),
) {
  return decodeRuntime(ext.runtime, (id, field) => {
    let actions: Record<string, unknown>;
    try {
      actions = record(ext.actions === undefined ? {} : ext.actions, "extensions.actions");
    } catch {
      throw new RuntimeConfigError("extensions.actions must be a mapping");
    }
    if (!Object.hasOwn(actions, id))
      throw new RuntimeConfigError(`${field} must name a registered extensions.actions entry`);
    const raw = actions[id];
    if (!raw || typeof raw !== "object" || !("purpose" in raw) || raw.purpose !== "observe")
      throw new RuntimeConfigError(`${field} must reference an action with purpose observe`);
    if (Object.hasOwn(raw, "flaky_retries"))
      throw new RuntimeConfigError(
        `extensions.actions.${id}.flaky_retries is only valid for a verification stage`,
      );
    try {
      const action = decoded.get(id) ?? decodeAction(root, repos, raw, field);
      decoded.set(id, action);
      return { argv: action.argv, cwd: localPath(root, action.cwd) };
    } catch {
      throw new RuntimeConfigError(
        `${field} references an invalid extensions.actions entry. Check argv, cwd, purpose, and inputs`,
      );
    }
  });
}

/** Retain the runtime binding's configuration diagnostic while probing the installed command. */
export function diagnoseRuntimeAction(
  root: string,
  repos: string[],
  primitive: string,
  binding: RuntimeBinding,
  action: Action,
) {
  const field = `extensions.runtime.${primitive}.action`;
  try {
    diagnoseActionProgram(root, repos, action, field);
  } catch {
    throw new RuntimeConfigError(
      `${field} references an invalid extensions.actions entry. Check argv, cwd, purpose, and inputs`,
    );
  }
  checkRuntimeRecursion(binding, field, true);
}

/** Inspect configured tools without launching them. Throw the first diagnostic, with runtime bindings first. */
export function diagnoseInstanceActionPrograms(
  root: string,
  {
    repos,
    runtime,
    actions,
  }: {
    repos: string[];
    runtime: ReadonlyMap<string, RuntimeBinding>;
    actions: ReadonlyMap<string, Effective<Action>>;
  },
) {
  const runtimeActions = new Set<string>();
  for (const [primitive, binding] of runtime) {
    diagnoseRuntimeAction(root, repos, primitive, binding, actions.get(binding.action)!.value);
    runtimeActions.add(binding.action);
  }
  for (const { id, value, source } of actions.values()) {
    if (!runtimeActions.has(id))
      diagnoseActionProgram(root, repos, value, `${source} extensions.actions.${id}`);
  }
}

/** Resolve runtime settings without requiring unrelated extension settings or kit assets. */
export function resolveRuntimeInstance(root: string, diagnose = false) {
  try {
    const { repos, ext } = readInstanceConfig(root);
    const actions = new Map<string, Action>();
    const runtime = resolveRuntimeBindings(root, repos, ext, actions);
    if (diagnose) {
      for (const [primitive, binding] of runtime)
        diagnoseRuntimeAction(root, repos, primitive, binding, actions.get(binding.action)!);
    }
    return { repos, runtime };
  } catch (error) {
    if (error instanceof RuntimeConfigError) throw error;
    throw new RuntimeConfigError(
      "Invalid .workbench/workbench.yaml. Check its instance and extensions settings",
    );
  }
}

/** Link a stage to admitted actions and validate parser and observer purposes in field order. */
export function decodeStage(v: unknown, path: string, actions: Map<string, Effective<Action>>): Stage {
  const s = record(v, path);
  known(
    s,
    [
      "action",
      "options",
      "observe",
      "failure_parser",
      "when_globs",
      "exclude_globs",
      "depends_on",
      "always",
      "flaky_retries",
      "timeout_ms",
      "required_fixture_env",
    ],
    path,
  );
  const action = str(s.action, path + ".action");
  const write = actions.get(action)?.value;
  if (!write) throw new Error(`${path}.action references unknown action ${action}; define it under actions`);
  const { purpose } = write;
  const hasCondition = Object.hasOwn(s, "when_globs");
  const conditionField = path + ".when_globs";
  if (hasCondition && purpose !== "verify")
    throw new Error(conditionField + " is only valid for a verification stage");
  const retries = s.flaky_retries;
  if (Object.hasOwn(s, "flaky_retries")) {
    const field = verificationField(path, "flaky_retries");
    if (purpose !== "verify") throw new Error(field + " is only valid for a verification stage");
    if (typeof retries !== "number" || !Number.isInteger(retries) || retries < 0 || retries > 2)
      throw new Error(field + " must be an integer from 0 to 2");
  }
  if (purpose === "parse") throw new Error(path + ".action must not run a parse action directly");
  if (purpose === "prepare")
    throw new Error(`${path}.action cannot bind action ${action} with purpose prepare`);
  const stage: Stage = {
    action,
    options:
      s.options === undefined || (Array.isArray(s.options) && !s.options.length)
        ? []
        : strings(s.options, path + ".options"),
  };
  if (typeof retries === "number" && retries > 0) stage.flaky_retries = retries;
  if (Object.hasOwn(s, "timeout_ms")) {
    const field = verificationField(path, "timeout_ms");
    if (purpose !== "verify") throw new Error(field + " is only valid for a verification stage");
    const value = s.timeout_ms;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
      throw new Error(field + " must be a positive integer up to 2147483647");
    stage.timeout_ms = value;
  }
  if (s.failure_parser !== undefined) {
    const field = path + ".failure_parser";
    if (purpose !== "verify") throw new Error(field + " is only valid for a verification stage");
    const parser = str(s.failure_parser, field);
    if (actions.get(parser)?.value.purpose !== "parse")
      throw new Error(
        field +
          " must name a registered action with purpose parse; see forge instance contract failure_parser",
      );
    stage.failure_parser = parser;
  }
  if (hasCondition) {
    if (!Array.isArray(s.when_globs) || !s.when_globs.length)
      throw new Error(conditionField + " must be a nonempty array of repository-relative globs");
    stage.when_globs = s.when_globs.map((glob, index) => repositoryGlob(glob, `${conditionField}[${index}]`));
  }
  if (Object.hasOwn(s, "exclude_globs")) {
    const field = path + ".exclude_globs";
    if (purpose !== "verify") throw new Error(field + " is only valid for a verification stage");
    if (!Array.isArray(s.exclude_globs) || !s.exclude_globs.length)
      throw new Error(field + " must be a nonempty array of repository-relative globs");
    stage.exclude_globs = s.exclude_globs.map((glob, index) => repositoryGlob(glob, `${field}[${index}]`));
  }
  if (Object.hasOwn(s, "depends_on")) {
    const field = path + ".depends_on";
    if (purpose !== "verify") throw new Error(field + " is only valid for a verification stage");
    if (!Array.isArray(s.depends_on)) throw new Error(field + " must be an array of stage IDs");
    const seen = new Set<string>();
    const dependencies = s.depends_on.map((dependency: unknown, index) => {
      const entry = `${field}[${index}]`;
      if (typeof dependency !== "string" || !instanceId.test(dependency))
        throw new Error(entry + " must be a valid stage ID");
      if (seen.has(dependency)) throw new Error(`${entry}: duplicate stage ID ${dependency}`);
      seen.add(dependency);
      return dependency;
    });
    if (dependencies.length) stage.depends_on = dependencies;
  }
  if (Object.hasOwn(s, "always")) {
    const field = verificationField(path, "always");
    if (purpose !== "verify") throw new Error(field + " is only valid for a verification stage");
    if (typeof s.always !== "boolean") throw new Error(field + " must be a boolean");
    if (s.always) stage.always = true;
  }
  if (Object.hasOwn(s, "required_fixture_env"))
    stage.required_fixture_env = requiredFixtureEnv(
      s.required_fixture_env,
      verificationField(path, "required_fixture_env"),
    );
  if (s.observe === undefined) return stage;
  const observe = str(s.observe, path + ".observe");
  const observer = actions.get(observe)?.value;
  if (observe === action || observer?.purpose !== "observe")
    throw new Error(path + ".observe must name a distinct read-only action with purpose observe");
  if (!deliveryPurposes.has(write.purpose))
    throw new Error(path + ".observe is only valid for a delivery action");
  if (
    normalize(observer.cwd) === normalize(write.cwd) &&
    JSON.stringify(observer.argv) === JSON.stringify([...write.argv, ...stage.options])
  )
    throw new Error(path + ".observe must use a different command from the delivery action");
  return { ...stage, observe };
}

/** Preserve configured order while checking that every reference exists and has the required purpose. */
export function validateStageRefs(
  stages: Map<string, Effective<Stage>>,
  actions: Map<string, Effective<Action>>,
  refs: string[],
  path: string,
  name: "verification" | "delivery",
) {
  for (const id of refs) {
    const stage = stages.get(id);
    if (!stage) throw new Error(`${path} references unknown stage ${id}; define it under stages`);
    const purpose = stage.source === "core" ? id : actions.get(stage.value.action)!.value.purpose;
    const compatible = name === "verification" ? purpose === "verify" : deliveryPurposes.has(purpose);
    if (!compatible) throw new Error(`${path}: stage ${id} has purpose ${purpose}; select a ${name} stage`);
  }
  return refs;
}

/** Reject invalid references and cycles throughout the declared stage graph, before validating selections. */
export function validateStageDependencies(
  stages: Map<string, Effective<Stage>>,
  actions: Map<string, Effective<Action>>,
  path: string,
) {
  for (const { id, value } of stages.values()) {
    for (const [index, dependency] of (value.depends_on ?? []).entries()) {
      const field = `${path}.${id}.depends_on[${index}]`;
      const target = stages.get(dependency);
      if (!target) throw new Error(`${field} references unknown stage ${dependency}; define it under stages`);
      const purpose = target.source === "core" ? dependency : actions.get(target.value.action)!.value.purpose;
      if (purpose !== "verify")
        throw new Error(
          `${field}: stage ${dependency} has purpose ${purpose}; expected a verification stage`,
        );
      if (id === dependency)
        throw new Error(`${field}: stage ${id} cannot depend on itself (self-dependency)`);
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      const active = [...visiting];
      const cycle = active.slice(active.indexOf(id)).concat(id);
      throw new Error(`${path}.${id}.depends_on contains a dependency cycle: ${cycle.join(" -> ")}`);
    }
    visiting.add(id);
    for (const dependency of stages.get(id)!.value.depends_on ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of stages.keys()) visit(id);
}

/** Require directly referenced dependencies to be present earlier in the configured verification list. */
export function validateVerificationStageOrder(
  stages: Map<string, Effective<Stage>>,
  refs: string[],
  path: string,
) {
  const positions = new Map<string, number>();
  for (const [index, id] of refs.entries()) if (!positions.has(id)) positions.set(id, index);
  for (const [id, index] of positions) {
    for (const dependency of stages.get(id)!.value.depends_on ?? []) {
      const position = positions.get(dependency);
      if (position === undefined)
        throw new Error(
          `${path}: stage ${id} depends_on ${dependency}, which is missing from the verification list`,
        );
      if (position >= index)
        throw new Error(
          `${path}: stage ${id} depends_on ${dependency}, which must appear earlier in verification stage order`,
        );
    }
  }
  return refs;
}
