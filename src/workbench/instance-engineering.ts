import { canonicalRepoPath } from "./config";
import { defaultEngineeringRules, type EngineeringRules } from "./engineering-defaults";
import { instanceId, known, record, str, type Effective } from "./instance-config";

interface EngineeringSettings {
  configured: boolean;
  default: Effective<EngineeringRules>;
  repos: Map<string, Effective<EngineeringRules>>;
}

/** Require a plain mapping; tagged YAML collections and scalars may decode to objects. */
function engineeringRecord(value: unknown, path: string): Record<string, unknown> {
  const mapping = record(value, path);
  if (Object.getPrototypeOf(mapping) !== Object.prototype) throw new Error(path + " must be a mapping");
  return mapping;
}

/** Decode one rule operation array, validating IDs and retaining declared order. */
function entries(layer: Record<string, unknown>, key: "invariants" | "preferences", path: string) {
  if (!Object.hasOwn(layer, key)) return [];
  const values = layer[key];
  const field = path + "." + key;
  if (!Array.isArray(values)) throw new Error(field + " must be an array");
  const seen = new Set<string>();
  return values.map((value, index) => {
    const loc = field + "[" + index + "]";
    const entry = engineeringRecord(value, loc);
    known(entry, key === "invariants" ? ["id", "rule"] : ["id", "rule", "disabled"], loc);
    const id = str(entry.id, loc + ".id");
    if (!instanceId.test(id)) throw new Error(loc + ".id is invalid: " + id);
    const normalized = id.toLowerCase();
    if (seen.has(normalized)) throw new Error(loc + " repeats rule ID " + id);
    seen.add(normalized);
    return { entry, id, normalized, loc };
  });
}

/** Apply one layer without mutating inherited records or allowing any invariant replacement. */
function mergeRules(base: EngineeringRules, layer: Record<string, unknown>, path: string): EngineeringRules {
  const invariants = new Map(base.invariants.map((rule) => [rule.id.toLowerCase(), rule]));
  const preferences = new Map(base.preferences.map((rule) => [rule.id.toLowerCase(), rule]));
  for (const { entry, id, normalized, loc } of entries(layer, "invariants", path)) {
    if (invariants.has(normalized) || preferences.has(normalized))
      throw new Error(loc + " cannot reuse existing rule ID " + id);
    invariants.set(normalized, { id, rule: str(entry.rule, loc + ".rule"), source: "workbench" });
  }
  for (const { entry, id, normalized, loc } of entries(layer, "preferences", path)) {
    if (invariants.has(normalized)) throw new Error(loc + " cannot use invariant ID " + id);
    const previous = preferences.get(normalized);
    const hasRule = Object.hasOwn(entry, "rule");
    const hasDisabled = Object.hasOwn(entry, "disabled");
    if (hasDisabled && typeof entry.disabled !== "boolean")
      throw new Error(loc + ".disabled must be a boolean");
    if (entry.disabled === true && hasRule) throw new Error(loc + " cannot combine disabled: true with rule");
    if (!hasRule && !hasDisabled) throw new Error(loc + " must provide rule or disabled");
    if (!hasRule && !previous) throw new Error(loc + " cannot toggle unknown preference ID " + id);
    preferences.set(normalized, {
      id: previous?.id ?? id,
      rule: hasRule ? str(entry.rule, loc + ".rule") : previous!.rule,
      enabled: entry.disabled !== true,
      source: "workbench",
    });
  }
  return { invariants: [...invariants.values()], preferences: [...preferences.values()] };
}

/** Validate every configured repository against the global rules before exposing any results. */
export function decodeEngineering(
  file: string,
  extensions: Record<string, unknown>,
  registeredRepos: string[],
): EngineeringSettings {
  const configured = Object.hasOwn(extensions, "engineering");
  const path = file + " extensions.engineering";
  const global = configured ? engineeringRecord(extensions.engineering, path) : {};
  known(global, ["invariants", "preferences", "repos"], path);
  const effective = mergeRules(defaultEngineeringRules(), global, path);
  const item = (id: string, value: EngineeringRules): Effective<EngineeringRules> => ({
    kind: "engineering",
    id,
    source: configured ? file : "core",
    value,
  });
  const repos = new Map<string, Effective<EngineeringRules>>();
  const scoped = Object.hasOwn(global, "repos") ? engineeringRecord(global.repos, path + ".repos") : {};
  for (const [repo, value] of Object.entries(scoped)) {
    const loc = path + ".repos[" + repo + "]";
    if (!registeredRepos.includes(repo)) throw new Error(loc + " is not a registered repository");
    const layer = engineeringRecord(value, loc);
    known(layer, ["invariants", "preferences"], loc);
    repos.set(repo, item(repo, mergeRules(effective, layer, loc)));
  }
  return { configured, default: item("default", effective), repos };
}

/** Resolve the exact default selector before normalizing repo paths, allowing ./default as a repo. */
export function selectEngineering(
  root: string,
  settings: EngineeringSettings,
  registeredRepos: string[],
  selector = "default",
): Effective<EngineeringRules> {
  if (selector === "default") return settings.default;
  const repo = canonicalRepoPath(root, selector);
  if (!registeredRepos.includes(repo)) throw new Error('Unknown engineering repository "' + repo + '"');
  return settings.repos.get(repo) ?? { ...settings.default, id: repo };
}
