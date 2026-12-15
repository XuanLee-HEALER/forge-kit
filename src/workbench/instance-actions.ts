import { constants } from "node:fs";
import { accessSync, realpathSync, statSync, resolveProgram } from "../shared/read-observer";
import { basename, isAbsolute, normalize } from "node:path";
import { decodeRuntime, RuntimeConfigError } from "../rt/config";
import {
  failureParserCommandIssue,
  failureParserProgram,
  failureParserScript,
} from "../shared/failure-parser-command";
import { localPath, relativePath } from "../shared/local-files";
import { known, readInstanceConfig, record, str, strings, type Effective } from "./instance-config";
import { isProjectVerification, projectDirectory } from "./instance-verification";
import { preparePathWithRelativeEntries } from "./isolated-prepare-program";

export interface Action {
  argv: string[];
  cwd: string;
  purpose: string;
  inputs?: string[];
}
export interface Stage {
  action: string;
  options: string[];
  observe?: string;
  failure_parser?: string;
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

/** Validate declared inputs and executable paths. Project-relative paths may exist only in the selected revision. */
export function decodeAction(root: string, repos: string[], value: unknown, path: string): Action {
  const a = record(value, path);
  known(a, ["argv", "cwd", "purpose", "inputs"], path);
  const argv = strings(a.argv, path + ".argv");
  const cwd = str(a.cwd === undefined ? "." : a.cwd, path + ".cwd");
  const purpose = str(a.purpose, path + ".purpose");
  const parser = purpose === "parse";
  const project =
    isProjectVerification({ purpose, cwd }, repos) || (parser && projectDirectory(cwd, repos) !== undefined);
  const dir = project ? root : localPath(root, cwd);
  if (!project && !statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`${path}.cwd directory missing: ${cwd}`);
  let executable: string | null = null;
  const candidateProgram =
    project &&
    !isAbsolute(argv[0]) &&
    (argv[0].includes("/") || (purpose === "prepare" && preparePathWithRelativeEntries()));
  if (candidateProgram) {
    relativePath(argv[0]);
  } else {
    executable = parser
      ? failureParserProgram(argv[0], dir)
      : resolveProgram(argv[0], { cwd: dir, PATH: process.env.PATH });
    const mode = executable && statSync(executable, { throwIfNoEntry: false });
    if (!mode || !mode.isFile() || !(mode.mode & 0o111))
      throw new Error(
        `${path}.argv[0] is not executable: ${argv[0]}; install the program or correct its path`,
      );
  }
  if (basename(argv[0]) === "forge" && ["instance", "verify", "ship"].includes(argv[1]))
    throw new Error(`${path}.argv recursively invokes a workflow; configure the underlying program`);
  const parserProgram = parser && executable ? realpathSync(executable) : undefined;
  if (parser) {
    const script = failureParserScript(argv, parserProgram);
    if (script && !isAbsolute(script)) {
      if (project) relativePath(script);
      else {
        const file = localPath(dir, script);
        if (!statSync(file, { throwIfNoEntry: false })?.isFile())
          throw new Error(`${path}.argv interpreter script is missing: ${script}`);
        accessSync(file, constants.R_OK);
      }
    }
  }
  const action: Action = { argv, cwd, purpose };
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
  if (parser) {
    const issue = failureParserCommandIssue(argv, action.inputs, project ? undefined : dir, parserProgram);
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

/** Resolve runtime settings without requiring unrelated extension settings or kit assets. */
export function resolveRuntimeInstance(root: string) {
  try {
    const { repos, ext } = readInstanceConfig(root);
    return { repos, runtime: resolveRuntimeBindings(root, repos, ext) };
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
  known(s, ["action", "options", "observe", "failure_parser"], path);
  const action = str(s.action, path + ".action");
  const write = actions.get(action)?.value;
  if (!write) throw new Error(`${path}.action references unknown action ${action}; define it under actions`);
  const { purpose } = write;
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
