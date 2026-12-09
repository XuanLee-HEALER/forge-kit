import { enterVerificationScope } from "../verify/verification-scope";
import {
  defaultVerificationTimeout,
  VerificationLog,
  verificationLogDirectory,
} from "../verify/verification-log";
import { findKitRoot } from "./kit-root";
import { accessSync, constants, existsSync, realpathSync, statSync, writeSync } from "node:fs";
import { basename, isAbsolute, normalize, relative } from "node:path";
import { parseDocument } from "yaml";
import { locateRepo } from "../git/git";
import {
  canonicalRepoPath,
  deliverySettings,
  decodeModelsConfig,
  loadShipPolicy,
  loadWorkbenchConfig,
  reviewRoles,
  type ReviewRole,
} from "./config";
import { decodeRuntime, RuntimeConfigError } from "../rt/config";

import { localPath, readRequired, relativePath } from "../shared/local-files";
import { CORE_SKILLS, installedSkill, planSkill, readCoreSkill, skillSources } from "./skills";
import {
  failureParserCommandIssue,
  failureParserProgram,
  failureParserScript,
} from "../shared/failure-parser-command";

export { localPath, readRequired } from "../shared/local-files";
export { CORE_SKILLS } from "./skills";

function record(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${field} must be a mapping`);
  return v as Record<string, unknown>;
}
function str(v: unknown, field: string): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${field} must be a nonempty string`);
  return v;
}
function strings(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || !v.length) throw new Error(`${field} must be a nonempty array`);
  return v.map((s, i) => str(s, `${field}[${i}]`));
}
const instanceId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const reservedEvidence = new Set([
  "commit",
  "verify",
  "lint",
  "test",
  "build",
  "hurl",
  "review",
  "review_selection",
  "pr",
  "prod",
  "note",
]);
function requiredEvidence(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new Error(path + " must be an array of evidence kinds");
  const seen = new Set<string>();
  return value.map((kind: unknown, index) => {
    const entry = `${path}[${index}]`;
    if (typeof kind !== "string" || !instanceId.test(kind))
      throw new Error(entry + " must be a valid evidence kind ID");
    if (reservedEvidence.has(kind)) throw new Error(`${entry}: reserved evidence kind "${kind}"`);
    if (seen.has(kind)) throw new Error(`${entry}: duplicate evidence kind "${kind}"`);
    seen.add(kind);
    return kind;
  });
}
function known(v: Record<string, unknown>, keys: string[], path: string) {
  for (const key of Object.keys(v))
    if (!keys.includes(key)) throw new Error(`Unknown field ${path}.${key}; use ${keys.join(", ")}`);
}
function load<T>(file: string, fn: (bytes: Buffer) => T): T {
  try {
    return fn(readRequired(file));
  } catch (e) {
    throw new Error(
      `Configuration load failed at ${file}; check the file and retry. ${e instanceof Error ? e.message : e}`,
    );
  }
}

interface Action {
  argv: string[];
  cwd: string;
  purpose: string;
  inputs?: string[];
}
interface Stage {
  action: string;
  options: string[];
  observe?: string;
  failure_parser?: string;
}
const deliveryPurposes = new Set([
  "deliver",
  "delivery",
  "deploy",
  "deployment",
  "ship",
  "release",
  "prod-write",
]);
interface Effective<T> {
  kind: string;
  id: string;
  value: T;
  source: string;
}

export type VerificationEnvironment = "worktree" | "isolated";
interface VerificationSelection {
  environment: VerificationEnvironment;
  stages: string[];
  required_evidence: string[];
}
interface VerificationSettings extends VerificationSelection {
  max_concurrent?: number;
  timeout_ms: number;
  failure_log_retention_days: number;
  repos: Record<string, Partial<VerificationSelection>>;
}

export interface ReviewSettings {
  required_roles?: Partial<Record<"full" | "targeted" | "light", ReviewRole[]>>;
  role_triggers?: { role: ReviewRole; globs: string[]; repos?: string[] }[];
}

export interface TechStackRule {
  id: string;
  when: string;
  prefer: string;
  avoid?: string[];
  ref?: string;
}

interface TechStackSettings {
  repo: string;
  rules: TechStackRule[];
}

function parseInstanceYaml(bytes: Buffer): unknown {
  const document = parseDocument(bytes.toString(), { logLevel: "silent", prettyErrors: false });
  if (document.errors.length) throw document.errors[0];
  return document.toJS();
}

function decodeTechStackRules(raw: unknown, path: string, seen: Set<string>): TechStackRule[] {
  if (!Array.isArray(raw)) throw new Error(path + " must be an array of rules");
  return raw.map((entry, index) => {
    const field = path + "[" + index + "]";
    const rule = record(entry, field);
    known(rule, ["id", "when", "prefer", "avoid", "ref"], field);
    const id = str(rule.id, field + ".id");
    if (!instanceId.test(id)) throw new Error(field + ".id must be a valid rule ID");
    if (seen.has(id)) throw new Error(field + ".id: duplicate rule ID " + id);
    seen.add(id);
    return {
      id,
      when: str(rule.when, field + ".when"),
      prefer: str(rule.prefer, field + ".prefer"),
      ...(Object.hasOwn(rule, "avoid") && { avoid: strings(rule.avoid, field + ".avoid") }),
      ...(Object.hasOwn(rule, "ref") && { ref: str(rule.ref, field + ".ref") }),
    };
  });
}

function decodeTechStackEntry(root: string, raw: unknown, path: string): TechStackRule[] {
  const seen = new Set<string>();
  if (Array.isArray(raw)) return decodeTechStackRules(raw, path, seen);
  const entry = record(raw, path);
  known(entry, ["file", "rules"], path);
  const hasFile = Object.hasOwn(entry, "file");
  const hasRules = Object.hasOwn(entry, "rules");
  if (!hasFile && !hasRules) throw new Error(path + " must configure file or rules");
  const external = hasFile
    ? loadTechStackFile(root, str(entry.file, path + ".file"), path + ".file", seen)
    : [];
  const inline = hasRules ? decodeTechStackRules(entry.rules, path + ".rules", seen) : [];
  return [...external, ...inline];
}

function loadTechStackFile(root: string, name: string, field: string, seen: Set<string>) {
  let file: string;
  try {
    file = localPath(root, name);
  } catch (error) {
    throw new Error(field + ": " + (error as Error).message);
  }
  return load(file, (bytes) => {
    const raw = parseInstanceYaml(bytes);
    if (Array.isArray(raw)) return decodeTechStackRules(raw, file, seen);
    const cfg = record(raw, file);
    known(cfg, ["rules"], file);
    return decodeTechStackRules(cfg.rules, file + ".rules", seen);
  });
}

function decodeTechStack(
  root: string,
  file: string,
  raw: unknown,
  registered: string[],
  mounted?: Set<string>,
): Map<string, Effective<TechStackSettings>> {
  const result = new Map<string, Effective<TechStackSettings>>();
  if (raw === undefined) return result;
  const path = file + " extensions.tech_stack";
  const cfg = record(raw, path);
  known(cfg, ["repos"], path);
  const reposPath = path + ".repos";
  const originalKeys = new Map<string, string>();
  for (const [key, entry] of Object.entries(record(cfg.repos, reposPath))) {
    const field = reposPath + "." + key;
    let repo: string;
    try {
      repo = canonicalRepoPath(root, key);
      if (mounted && !mounted.has(repo)) continue;
      str(key, field);
      if (!registered.includes(repo)) {
        relativePath(key);
        relativePath(repo);
      }
    } catch (error) {
      throw new Error(field + ": " + (error as Error).message);
    }
    const original = originalKeys.get(repo);
    if (original !== undefined)
      throw new Error(field + " and " + reposPath + "." + original + " refer to the same repository " + repo);
    originalKeys.set(repo, key);
    const rules = decodeTechStackEntry(root, entry, field);
    if (rules.length)
      result.set(repo, { kind: "tech_stack", id: repo, value: { repo, rules }, source: file });
  }
  return result;
}

function registeredRepoNames(cfg: Record<string, unknown>): string[] {
  if (!("repos" in cfg)) return [];
  if (!Array.isArray(cfg.repos) || !cfg.repos.every((repo) => typeof repo === "string"))
    throw new RuntimeConfigError(".workbench/workbench.yaml repos must be a string list");
  return cfg.repos;
}

export function loadTaskTechStack(root: string, repos: string[]): Map<string, Effective<TechStackSettings>> {
  if (!repos.length) return new Map();
  const file = localPath(root, ".workbench/workbench.yaml");
  if (!existsSync(file)) return new Map();
  return load(file, (bytes) => {
    const cfg = record(parseInstanceYaml(bytes), "workbench");
    const ext = record(cfg.extensions === undefined ? {} : cfg.extensions, file + " extensions");
    if (ext.tech_stack === undefined) return new Map();
    const registered = registeredRepoNames(cfg).map((repo) => canonicalRepoPath(root, repo));
    const mounted = new Set(repos.map((repo) => canonicalRepoPath(root, repo)));
    return decodeTechStack(root, file, ext.tech_stack, registered, mounted);
  });
}

function decodeReviewSettings(root: string, raw: unknown, path: string): ReviewSettings {
  const settings = record(raw, path);
  known(settings, ["required_roles", "role_triggers"], path);
  function reviewRole(value: unknown, field: string): ReviewRole {
    const role = reviewRoles.find((role) => role === value);
    if (!role) throw new Error(`${field} must be one of ${reviewRoles.join(", ")}`);
    return role;
  }
  const review: ReviewSettings = {};
  if (Object.hasOwn(settings, "required_roles")) {
    const field = `${path}.required_roles`;
    const required = record(settings.required_roles, field);
    const depths = ["full", "targeted", "light"] as const;
    known(required, [...depths], field);
    if (Object.hasOwn(required, "targeted") && Object.hasOwn(required, "light"))
      throw new Error(`${field}.targeted and ${field}.light are mutually exclusive`);
    review.required_roles = {};
    for (const depth of depths) {
      if (!Object.hasOwn(required, depth)) continue;
      const listPath = `${field}.${depth}`;
      const roles = strings(required[depth], listPath).map((role, index) =>
        reviewRole(role, `${listPath}[${index}]`),
      );
      review.required_roles[depth] = [...new Set(roles)];
    }
  }
  if (Object.hasOwn(settings, "role_triggers")) {
    const field = `${path}.role_triggers`;
    if (!Array.isArray(settings.role_triggers)) throw new Error(`${field} must be an array`);
    review.role_triggers = settings.role_triggers.map((value, index) => {
      const rulePath = `${field}[${index}]`;
      const rule = record(value, rulePath);
      known(rule, ["role", "globs", "repos"], rulePath);
      const role = reviewRole(rule.role, `${rulePath}.role`);
      const globs = strings(rule.globs, `${rulePath}.globs`);
      if (!Object.hasOwn(rule, "repos")) return { role, globs };
      const reposPath = `${rulePath}.repos`;
      if (!Array.isArray(rule.repos)) throw new Error(`${reposPath} must be a string array`);
      const repos = rule.repos.map((repo, index) => {
        const repoPath = `${reposPath}[${index}]`;
        const name = str(repo, repoPath);
        try {
          return canonicalRepoPath(root, name);
        } catch (error) {
          throw new Error(`${repoPath} could not be resolved: ${(error as Error).message}`);
        }
      });
      return { role, globs, repos };
    });
  }
  return review;
}

export function resolveVerificationForRepo(
  config: { verification: Effective<VerificationSettings> },
  repo: string,
): VerificationSelection {
  const global = config.verification.value;
  const override = Object.hasOwn(global.repos, repo) ? global.repos[repo] : undefined;
  return {
    environment: override?.environment ?? global.environment ?? "worktree",
    stages: override?.stages ?? global.stages ?? [],
    required_evidence: override?.required_evidence ?? global.required_evidence ?? [],
  };
}

export function missingVerificationStages(repo: string) {
  return `No verification stages configured for repository "${repo}". Run $apply or configure extensions.verification.repos.${repo}.stages (or extensions.verification.stages) in .workbench/workbench.yaml.`;
}

function readInstanceConfig(root: string) {
  let file: string;
  let cfg: Record<string, unknown>;
  try {
    file = localPath(root, ".workbench/workbench.yaml");
    cfg = record(parseInstanceYaml(readRequired(file)), "workbench");
  } catch {
    throw new RuntimeConfigError(
      "Cannot load .workbench/workbench.yaml. Use a readable local file with a valid YAML mapping",
    );
  }
  if ("name" in cfg) str(cfg.name, file + " name");
  if ("git_org" in cfg && typeof cfg.git_org !== "string")
    throw new Error(file + " git_org must be a string");
  const repos = registeredRepoNames(cfg);
  const loc = `${file} extensions`;
  const ext = record(cfg.extensions === undefined ? {} : cfg.extensions, loc);
  known(
    ext,
    [
      "actions",
      "stages",
      "verification",
      "delivery",
      "review",
      "skills",
      "runtime",
      "tech_stack",
      "optional_skips",
    ],
    loc,
  );
  function section(name: string) {
    return record(ext[name] === undefined ? {} : ext[name], loc + "." + name);
  }
  return { file, repos, ext, loc, section };
}

function decodeAction(root: string, repos: string[], value: unknown, path: string): Action {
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
  if (project && argv[0].includes("/") && !isAbsolute(argv[0])) {
    relativePath(argv[0]);
  } else {
    executable = parser
      ? failureParserProgram(argv[0], dir)
      : Bun.which(argv[0], { cwd: dir, PATH: process.env.PATH });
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

function resolveRuntimeBindings(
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

export function resolveInstanceSettings(root: string) {
  const { file, ext, loc, section } = readInstanceConfig(root);
  const optionalSkips = new Set<string>();
  if (ext.optional_skips !== undefined) {
    const allowed = ["runtime", "review", "skill_addenda", "failure_parser", "tech_stack"];
    if (!Array.isArray(ext.optional_skips)) throw new Error(loc + ".optional_skips must be an array");
    for (const [index, name] of ext.optional_skips.entries()) {
      const field = loc + ".optional_skips[" + index + "]";
      if (!allowed.includes(name))
        throw new Error(
          field + " has invalid value " + String(name) + "; expected one of " + allowed.join(", "),
        );
      if (optionalSkips.has(name)) throw new Error(field + " repeats " + name);
      optionalSkips.add(name);
    }
  }
  const review: Effective<ReviewSettings> | undefined = Object.hasOwn(ext, "review")
    ? {
        kind: "review",
        id: "default",
        source: file,
        value: decodeReviewSettings(root, ext.review, `${loc}.review`),
      }
    : undefined;
  const { repos } = load(file, () => {
    try {
      return loadWorkbenchConfig(root);
    } catch (error) {
      if (ext.runtime === undefined) throw error;
      throw new RuntimeConfigError(
        "Invalid .workbench/workbench.yaml. Check its instance and policy settings",
      );
    }
  });
  const techStack = decodeTechStack(root, file, ext.tech_stack, repos);
  function values<T>(name: string, decode: (v: unknown, id: string) => T) {
    const map = new Map<string, Effective<T>>();
    for (const [id, v] of Object.entries(section(name))) {
      if (!instanceId.test(id)) throw new Error(`Invalid ID ${loc}.${name}.${id}`);
      map.set(id, { kind: name.slice(0, -1), id, value: decode(v, id), source: file });
    }
    return map;
  }
  const runtimeActions = new Map<string, Action>();
  const runtime = resolveRuntimeBindings(root, repos, ext, runtimeActions);
  const actions = values<Action>(
    "actions",
    (value, id) => runtimeActions.get(id) ?? decodeAction(root, repos, value, `${loc}.actions.${id}`),
  );
  const modelFile = process.env.FORGE_MODELS_TOML || localPath(root, ".workbench/models.toml");
  load(modelFile, (bytes) => decodeModelsConfig(Bun.TOML.parse(bytes.toString()), modelFile));
  load(localPath(root, ".workbench/ship-policy.yaml"), () => loadShipPolicy(root));
  const stages = values<Stage>("stages", (v, id) => {
    const path = `${loc}.stages.${id}`,
      s = record(v, path);
    known(s, ["action", "options", "observe", "failure_parser"], path);
    const action = str(s.action, path + ".action");
    if (!actions.has(action))
      throw new Error(`${path}.action references unknown action ${action}; define it under actions`);
    const purpose = actions.get(action)!.value.purpose;
    if (purpose === "parse") throw new Error(path + ".action must not run a parse action directly");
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
    const write = actions.get(action)!.value;
    if (!deliveryPurposes.has(write.purpose))
      throw new Error(path + ".observe is only valid for a delivery action");
    if (
      normalize(observer.cwd) === normalize(write.cwd) &&
      JSON.stringify(observer.argv) === JSON.stringify([...write.argv, ...stage.options])
    )
      throw new Error(path + ".observe must use a different command from the delivery action");
    return { ...stage, observe };
  });
  if (!stages.has("ship"))
    stages.set("ship", { kind: "stage", id: "ship", source: "core", value: { action: "ship", options: [] } });
  function stageRefs(refs: string[], path: string, name: "verification" | "delivery") {
    for (const id of refs) {
      const stage = stages.get(id);
      if (!stage) throw new Error(`${path} references unknown stage ${id}; define it under stages`);
      const purpose = stage.source === "core" ? id : actions.get(stage.value.action)!.value.purpose;
      const compatible = name === "verification" ? purpose === "verify" : deliveryPurposes.has(purpose);
      if (!compatible) throw new Error(`${path}: stage ${id} has purpose ${purpose}; select a ${name} stage`);
    }
    return refs;
  }
  const v = section("verification"),
    d = deliverySettings(section("delivery"));
  function positiveInteger(field: string, fallback: number, max: number) {
    const value = v[field] === undefined ? fallback : v[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
      throw new Error(loc + ".verification." + field + " must be a positive integer up to " + max);
    return value;
  }
  const verificationPath = loc + ".verification";
  known(
    v,
    [
      "environment",
      "stages",
      "required_evidence",
      "timeout_ms",
      "failure_log_retention_days",
      "max_concurrent",
      "repos",
    ],
    verificationPath,
  );
  known(d, ["endpoint", "stages"], loc + ".delivery");
  function verificationEnvironment(value: unknown, path: string): VerificationEnvironment {
    if (value !== "worktree" && value !== "isolated") throw new Error(path + " must be worktree or isolated");
    return value;
  }
  const overridesByRepo: VerificationSettings["repos"] = Object.create(null);
  const originalKeys = new Map<string, string>();
  for (const [key, value] of Object.entries(
    record(v.repos === undefined ? {} : v.repos, verificationPath + ".repos"),
  )) {
    const path = verificationPath + ".repos." + key;
    const repo = canonicalRepoPath(root, str(key, path));
    if (!repos.includes(repo)) throw new Error(path + " does not match a registered repository");
    if (originalKeys.has(repo))
      throw new Error(
        path +
          " and " +
          verificationPath +
          ".repos." +
          originalKeys.get(repo) +
          " refer to the same repository " +
          repo,
      );
    originalKeys.set(repo, key);
    const settings = record(value, path);
    known(settings, ["environment", "stages", "required_evidence"], path);
    if (!Object.keys(settings).length)
      throw new Error(path + " must configure environment or stages, or set required_evidence");
    overridesByRepo[repo] = {
      ...(Object.hasOwn(settings, "environment") && {
        environment: verificationEnvironment(settings.environment, path + ".environment"),
      }),
      ...(Object.hasOwn(settings, "stages") && {
        stages: stageRefs(strings(settings.stages, path + ".stages"), path + ".stages", "verification"),
      }),
      ...(Object.hasOwn(settings, "required_evidence") && {
        required_evidence: requiredEvidence(settings.required_evidence, path + ".required_evidence"),
      }),
    };
  }
  const verification: Effective<VerificationSettings> = {
    kind: "verification",
    id: "default",
    source: ext.verification === undefined ? "core" : file,
    value: {
      ...(v.max_concurrent !== undefined && {
        max_concurrent: positiveInteger("max_concurrent", 1, Number.MAX_SAFE_INTEGER),
      }),
      timeout_ms: positiveInteger("timeout_ms", defaultVerificationTimeout, 2_147_483_647),
      failure_log_retention_days: positiveInteger("failure_log_retention_days", 7, Number.MAX_SAFE_INTEGER),
      environment: verificationEnvironment(
        v.environment === undefined ? "worktree" : v.environment,
        verificationPath + ".environment",
      ),
      stages:
        v.stages === undefined || (Array.isArray(v.stages) && !v.stages.length)
          ? []
          : stageRefs(
              strings(v.stages, verificationPath + ".stages"),
              verificationPath + ".stages",
              "verification",
            ),
      required_evidence:
        v.required_evidence === undefined
          ? []
          : requiredEvidence(v.required_evidence, verificationPath + ".required_evidence"),
      repos: overridesByRepo,
    },
  };
  const delivery = {
    kind: "delivery",
    id: "default",
    source: ext.delivery === undefined ? "core" : file,
    value: {
      endpoint: str(d.endpoint === undefined ? "pr" : d.endpoint, loc + ".delivery.endpoint"),
      stages: stageRefs(
        d.stages === undefined ? ["ship"] : strings(d.stages, loc + ".delivery.stages"),
        loc + ".delivery.stages",
        "delivery",
      ),
    },
  };
  for (const repo of repos) {
    for (const id of resolveVerificationForRepo({ verification }, repo).stages) {
      const { action, failure_parser } = stages.get(id)!.value;
      for (const actionId of failure_parser ? [action, failure_parser] : [action]) {
        const action = actions.get(actionId)!;
        try {
          verificationDirectory(root, repo, action.value.cwd, repos);
        } catch (error) {
          throw new Error(
            `Repository "${repo}", verification stage "${id}", ${loc}.actions.${action.id}.cwd: ${(error as Error).message}`,
          );
        }
      }
    }
  }
  const sources = skillSources(section("skills"), loc + ".skills");
  return {
    actions,
    stages,
    optionalSkips,
    skillSources: sources,
    verification,
    delivery,
    repos,
    runtime,
    techStack,
    ...(review && { review }),
  };
}

// An explicit release is an installer input. An installed command uses the projections
// published together with its lock, even when the releasing checkout moves or advances.
export function resolveInstance(root: string, kitRoot?: string) {
  const lockPath = localPath(root, ".workbench/kit-lock.json");
  const installed =
    !kitRoot && existsSync(lockPath)
      ? load(lockPath, (bytes) => {
          const lock = record(JSON.parse(bytes.toString()), "kit-lock");
          return {
            managed_files: record(lock.managed_files, "managed_files"),
            kit_version: lock.kit_version,
            skill_customizations:
              lock.skill_customizations === undefined
                ? undefined
                : record(lock.skill_customizations, "skill_customizations"),
            skill_overrides:
              lock.skill_overrides === undefined
                ? undefined
                : record(lock.skill_overrides, "skill_overrides"),
          };
        })
      : undefined;
  if (!installed && !kitRoot) kitRoot = findKitRoot();
  const settings = resolveInstanceSettings(root);
  const skills = new Map<string, ReturnType<typeof planSkill>["item"]>();
  const skillPlans = new Map<string, ReturnType<typeof planSkill>>();
  for (const id of CORE_SKILLS) {
    const source = settings.skillSources.get(id);
    if (installed) {
      const item = installedSkill(root, id, installed, source);
      if (item) skills.set(id, item);
    } else {
      const plan = planSkill(root, id, readCoreSkill(kitRoot!, id), source);
      skills.set(id, plan.item);
      skillPlans.set(id, plan);
    }
  }
  return { ...settings, skills, skillPlans };
}

// Configured paths use the workbench namespace. Only paths belonging to the
// target repository are projected into its isolated checkout.
export function verificationDirectory(root: string, repo: string, cwd: string, repos: string[]) {
  const owner = projectDirectory(cwd, [repo, ...repos]);
  if (owner === undefined) return { target: "instance", path: localPath(root, cwd) } as const;
  if (owner && owner !== repo) throw new Error("Verification cwd belongs to another repository: " + cwd);
  return { target: "checkout", path: owner ? relative(owner, normalize(cwd)) || "." : "." } as const;
}

// A repository path can exist only on the attached branch. Global discovery and
// sync must not inspect the instance checkout in place of the selected revision.
function projectDirectory(cwd: string, repos: string[]): string | undefined {
  const path = relativePath(cwd);
  if (path === ".") return "";
  const owner = repos
    .filter((r) => r !== "." && (path === r || path.startsWith(r + "/")))
    .sort((a, b) => b.length - a.length)[0];
  if (owner) return owner;
  if (repos.includes(".") && path !== ".workbench" && !path.startsWith(".workbench/")) return ".";
  return undefined;
}

export function isProjectVerification(action: Pick<Action, "purpose" | "cwd">, repos: string[]) {
  return action.purpose === "verify" && projectDirectory(action.cwd, repos) !== undefined;
}

export function verificationStageCwd(
  root: string,
  repo: string,
  checkout: string,
  cwd: string,
  repos: string[],
) {
  const directory = verificationDirectory(root, repo, cwd, repos);
  if (directory.target === "instance") return directory.path;
  const mapped = localPath(checkout, directory.path);
  if (!statSync(mapped, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("Verification cwd missing from the selected commit: " + cwd);
  return mapped;
}

export function runInstanceStage(
  root: string,
  id: string,
  verification?: {
    checkout: string;
    head: string;
    task: string;
    repo: string;
    log: VerificationLog;
    env: NodeJS.ProcessEnv;
    environment: VerificationEnvironment;
    config: ReturnType<typeof resolveInstance>;
    onResult?: (result: ReturnType<VerificationLog["run"]>) => void;
  },
  onOutput?: (stdout: Uint8Array, stderr: Uint8Array) => void,
) {
  const cfg = verification?.config ?? resolveInstance(root),
    stage = cfg.stages.get(id);
  if (!stage) throw new Error(`Unknown stage ${id}`);
  if (stage.source === "core") throw new Error("Stage ship requires the authorized forge ship executor");
  const action = cfg.actions.get(stage.value.action)!;
  if (action.value.purpose === "parse") throw new Error(`Stage ${id} cannot run a parse action directly`);
  if (
    cfg.delivery.value.stages.includes(id) ||
    deliveryPurposes.has(action.value.purpose) ||
    /ship|deploy|deliver|release|prod.write/i.test(action.value.purpose)
  )
    throw new Error(`Stage ${id} requires the authorized forge ship executor`);
  const scopes = enterVerificationScope(
    root,
    { stage: id, task: verification?.task, head: verification?.head },
    verification?.env,
  );
  const { argv, cwd } = action.value;
  let directory: string;
  let environment = verification?.environment;
  if (verification) {
    directory = verificationStageCwd(root, verification.repo, verification.checkout, cwd, cfg.repos);
  } else {
    const owner = action.value.purpose === "verify" ? projectDirectory(cwd, cfg.repos) : undefined;
    const current = action.value.purpose === "verify" ? locateRepo(root, process.cwd()) : null;
    const repo = owner || current?.repo;
    if (action.value.purpose === "verify")
      environment = repo
        ? resolveVerificationForRepo(cfg, repo).environment
        : cfg.verification.value.environment;
    directory =
      owner !== undefined && repo
        ? verificationStageCwd(
            root,
            repo,
            current?.repo === repo ? current.checkoutDir : localPath(root, repo),
            cwd,
            cfg.repos,
          )
        : localPath(root, cwd);
  }
  const env = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    ...verification?.env,
    FORGE_VERIFICATION_SCOPES: scopes,
    FORGE_ACTIVE_STAGE: id,
    ...(environment && { FORGE_VERIFY_ENVIRONMENT: environment }),
    ...(verification ? { FORGE_VERIFY_HEAD: verification.head } : {}),
    ...(verification && {
      FORGE_VERIFY_CHECKOUT: verification.checkout,
      FORGE_VERIFY_SHA: verification.head,
    }),
  };
  const command = [...argv, ...stage.value.options];
  if (action.value.purpose !== "verify" && !verification)
    return (
      Bun.spawnSync(command, { cwd: directory, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" })
        .exitCode ?? 1
    );
  const settings = cfg.verification.value;
  const log =
    verification?.log ??
    new VerificationLog(verificationLogDirectory(root, settings.failure_log_retention_days));
  try {
    const result = log.run(command, directory, env, settings.timeout_ms);
    verification?.onResult?.(result);
    if (onOutput) log.read(0, (chunk) => onOutput(chunk, Buffer.alloc(0)));
    if (!verification) {
      if (!result.code && !onOutput) log.read(0, (chunk) => writeSync(1, chunk));
      const meta = log.finish(result.code !== 0);
      if (result.code) console.error(id, "exit", result.code, meta.output_excerpt, meta.log_path);
    }
    return result.code;
  } finally {
    if (!verification) log.dispose();
  }
}
