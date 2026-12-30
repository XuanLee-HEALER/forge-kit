import { parseDocument } from "yaml";
import { RuntimeConfigError } from "./runtime-config";
import { localPath, readRequired } from "../shared/local-files";

/** Require a mapping at the named field and return the original values for domain decoding. */
export function record(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${field} must be a mapping`);
  return v as Record<string, unknown>;
}
/** Reject blank values at the named field while preserving the original string. */
export function str(v: unknown, field: string): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${field} must be a nonempty string`);
  return v;
}
/** Require a nonempty list and report invalid strings with their zero-based field index. */
export function strings(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || !v.length) throw new Error(`${field} must be a nonempty array`);
  return v.map((s, i) => str(s, `${field}[${i}]`));
}
export const instanceId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Reject the first unknown field in input order and report the allowed keys. */
export function known(v: Record<string, unknown>, keys: string[], path: string) {
  for (const key of Object.keys(v))
    if (!keys.includes(key)) throw new Error(`Unknown field ${path}.${key}; use ${keys.join(", ")}`);
}
/** Read and decode one required file, reporting any read or decode error with its path. */
export function load<T>(file: string, fn: (bytes: Buffer) => T): T {
  try {
    return fn(readRequired(file));
  } catch (e) {
    throw new Error(
      `Configuration load failed at ${file}; check the file and retry. ${e instanceof Error ? e.message : e}`,
    );
  }
}

export interface Effective<T> {
  kind: string;
  id: string;
  value: T;
  source: string;
}

/** Decode YAML with compact diagnostics and propagate the parser’s first error. */
export function parseInstanceYaml(bytes: Buffer): unknown {
  const document = parseDocument(bytes.toString(), { logLevel: "silent", prettyErrors: false });
  if (document.errors.length) throw document.errors[0];
  // Maps preserve YAML key types until profile IDs have been validated. Object
  // conversion would silently merge distinct keys such as "1" and 01.
  const mapping = document.toJS({ mapAsMap: true });
  const extensions = mapping instanceof Map ? mapping.get("extensions") : undefined;
  const verification = extensions instanceof Map ? extensions.get("verification") : undefined;
  if (verification instanceof Map) {
    const path = "extensions.verification";
    validateProfileKeys(verification.get("profiles"), path + ".profiles");
    const repos = verification.get("repos");
    if (repos instanceof Map) {
      for (const [repo, settings] of repos) {
        if (settings instanceof Map) {
          validateProfileKeys(settings.get("profiles"), path + ".repos." + String(repo) + ".profiles");
        }
      }
    }
  }
  return document.toJS();
}

/** Reject non-string names before YAML object conversion can erase their original type. */
function validateProfileKeys(profiles: unknown, path: string) {
  if (!(profiles instanceof Map)) return;
  for (const name of profiles.keys()) {
    if (typeof name !== "string")
      throw new RuntimeConfigError(path + " must use string profile IDs as keys (quote numeric names)");
  }
}

/** Read the declared list before canonicalizing paths or requiring mounted repositories. */
export function registeredRepoNames(cfg: Record<string, unknown>): string[] {
  if (!("repos" in cfg)) return [];
  if (!Array.isArray(cfg.repos) || !cfg.repos.every((repo) => typeof repo === "string"))
    throw new RuntimeConfigError(".workbench/workbench.yaml repos must be a string list");
  return cfg.repos;
}

/** Decode the shared YAML envelope, including the names of admitted extension sections. */
export function readInstanceConfig(root: string) {
  let file: string;
  let cfg: Record<string, unknown>;
  try {
    file = localPath(root, ".workbench/workbench.yaml");
    cfg = record(parseInstanceYaml(readRequired(file)), "workbench");
  } catch (error) {
    if (error instanceof RuntimeConfigError) throw error;
    throw new RuntimeConfigError(
      "Cannot load .workbench/workbench.yaml. Use a readable local file with a valid YAML mapping",
    );
  }
  if (Object.hasOwn(cfg, "flaky_retries"))
    throw new Error(file + " flaky_retries is only valid for a verification stage");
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
      "engineering",
      "security",
      "optional_skips",
      "pr_template",
      "commit_policy",
      "runs_cleanup",
      "harnesses",
    ],
    loc,
  );
  /** Decode an extension section on demand so callers control validation order. */
  function section(name: string) {
    return record(ext[name] === undefined ? {} : ext[name], loc + "." + name);
  }
  return { file, repos, ext, loc, section };
}
