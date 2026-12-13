import { existsSync } from "../shared/read-observer";
import { localPath, relativePath } from "../shared/local-files";
import { canonicalRepoPath, reviewRoles, type ReviewRole } from "./config";
import {
  instanceId,
  known,
  load,
  parseInstanceYaml,
  record,
  registeredRepoNames,
  str,
  strings,
  type Effective,
} from "./instance-config";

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

/** Decode rules in declaration order and reject IDs already seen in either source. */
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

/** Load external rules before inline rules and validate duplicates across both sources. */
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
  if (hasRules) {
    for (const rule of decodeTechStackRules(entry.rules, path + ".rules", seen)) external.push(rule);
  }
  return external;
}

/** Read rules through a workbench-local path and preserve the offending field on path errors. */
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

/** Resolve rules by canonical repo and restrict task reads to the requested mounted repositories. */
export function decodeTechStack(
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

/** Load only the tech-stack configuration relevant to the task’s mounted repositories. */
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

/** Decode review role lists and path triggers, preserving declaration order and rejecting conflicting depth aliases. */
export function decodeReviewSettings(root: string, raw: unknown, path: string): ReviewSettings {
  const settings = record(raw, path);
  known(settings, ["required_roles", "role_triggers"], path);
  /** Resolve the exact built-in role name for the field diagnostic. */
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
      const roles = new Set<ReviewRole>();
      // Validate every string before checking roles to preserve field diagnostics.
      for (const [index, role] of strings(required[depth], listPath).entries())
        roles.add(reviewRole(role, `${listPath}[${index}]`));
      review.required_roles[depth] = [...roles];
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
