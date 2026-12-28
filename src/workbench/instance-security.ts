import { canonicalRepoPath } from "./config";
import { known, record, str, type Effective } from "./instance-config";

interface SecurityBoundary {
  mode: "none" | "pre_delivery";
  exposure: string;
  auth_boundary: string;
  multi_tenant: boolean;
  agentic: boolean;
  untrusted_inputs: string[];
  assets: string[];
  out_of_scope: string[];
}

interface SecuritySettings {
  configured: boolean;
  default: Effective<SecurityBoundary>;
  repos: Map<string, Effective<SecurityBoundary>>;
}

function defaultBoundary(): SecurityBoundary {
  return {
    mode: "none",
    exposure: "",
    auth_boundary: "",
    multi_tenant: false,
    agentic: false,
    untrusted_inputs: [],
    assets: [],
    out_of_scope: [],
  };
}

/** Require a plain mapping, excluding objects produced by tagged YAML collections or scalars. */
function securityRecord(value: unknown, path: string): Record<string, unknown> {
  const mapping = record(value, path);
  if (Object.getPrototypeOf(mapping) !== Object.prototype) throw new Error(path + " must be a mapping");
  return mapping;
}

/** Replace only declared fields, validating explicit false, none and empty arrays as overrides. */
function mergeBoundary(
  base: SecurityBoundary,
  layer: Record<string, unknown>,
  path: string,
): SecurityBoundary {
  const effective = { ...base };
  if (Object.hasOwn(layer, "mode")) {
    if (layer.mode !== "none" && layer.mode !== "pre_delivery")
      throw new Error(path + ".mode must be none or pre_delivery");
    effective.mode = layer.mode;
  }
  for (const key of ["exposure", "auth_boundary"] as const) {
    if (Object.hasOwn(layer, key)) effective[key] = str(layer[key], path + "." + key);
  }
  for (const key of ["multi_tenant", "agentic"] as const) {
    if (!Object.hasOwn(layer, key)) continue;
    const value = layer[key];
    if (typeof value !== "boolean") throw new Error(path + "." + key + " must be a boolean");
    effective[key] = value;
  }
  for (const key of ["untrusted_inputs", "assets", "out_of_scope"] as const) {
    if (!Object.hasOwn(layer, key)) continue;
    const value = layer[key];
    const field = path + "." + key;
    if (!Array.isArray(value)) throw new Error(field + " must be an array");
    effective[key] = value.map((entry, index) => str(entry, `${field}[${index}]`));
  }
  return effective;
}

/** Validate all security layers before exposing any effective configuration. */
export function decodeSecurity(
  file: string,
  extensions: Record<string, unknown>,
  registeredRepos: string[],
): SecuritySettings {
  const configured = Object.hasOwn(extensions, "security");
  const path = file + " extensions.security";
  const global = configured ? securityRecord(extensions.security, path) : {};
  const defaults = defaultBoundary();
  const fields = Object.keys(defaults);
  known(global, [...fields, "repos"], path);
  const effective = mergeBoundary(defaults, global, path);
  const item = (id: string, value: SecurityBoundary): Effective<SecurityBoundary> => ({
    kind: "security",
    id,
    source: configured ? file : "core",
    value,
  });
  const repos = new Map<string, Effective<SecurityBoundary>>();
  const scoped = Object.hasOwn(global, "repos") ? securityRecord(global.repos, path + ".repos") : {};
  for (const [repo, value] of Object.entries(scoped)) {
    const loc = path + ".repos[" + repo + "]";
    if (!registeredRepos.includes(repo)) throw new Error(loc + " is not a registered repository");
    const layer = securityRecord(value, loc);
    known(layer, fields, loc);
    repos.set(repo, item(repo, mergeBoundary(effective, layer, loc)));
  }
  return { configured, default: item("default", effective), repos };
}

/** Resolve the global default or a registered repository's inherited security boundary. */
export function selectSecurity(
  root: string,
  settings: SecuritySettings,
  registeredRepos: string[],
  selector = "default",
): Effective<SecurityBoundary> {
  if (selector === "default") return settings.default;
  const repo = canonicalRepoPath(root, selector);
  if (!registeredRepos.includes(repo)) throw new Error('Unknown security repository "' + repo + '"');
  return settings.repos.get(repo) ?? { ...settings.default, id: repo };
}
