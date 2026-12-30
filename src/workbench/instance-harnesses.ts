import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalRepoPath } from "./config";
import { instanceId, known, record, str, strings, type Effective } from "./instance-config";
import { localPath, relativePath } from "../shared/local-files";

const lifecycleKeys = ["setup", "stage", "teardown"] as const;
const driftPolicies = ["forge-git-drift", "ancestor-and-diff", "exact"] as const;
const cleanupGuarantees = ["lease-manifest", "idempotent", "manual"] as const;

export interface Harness {
  repos: string[];
  description: string;
  entrypoint: string;
  lifecycle: Partial<Record<(typeof lifecycleKeys)[number], string[]>>;
  drift_policy?: (typeof driftPolicies)[number];
  cleanup_guarantee?: (typeof cleanupGuarantees)[number];
  docs?: string;
}

function enumValue<T extends string>(raw: unknown, allowed: readonly T[], field: string): T {
  if (typeof raw !== "string" || !allowed.includes(raw as T))
    throw new Error(field + " must be one of " + allowed.join(", "));
  return raw as T;
}

/** Validate a managed file at instance scope, or at each covered repo if absent there. */
function harnessFile(root: string, repos: string[], raw: unknown, field: string): string {
  const rel = str(raw, field);
  function check(scope: string): boolean {
    const file = localPath(scope, rel);
    if (!lstatSync(file, { throwIfNoEntry: false })) return false;
    const stat = statSync(file);
    if (!stat.isFile() || !(stat.mode & 0o444)) throw new Error("Expected a readable file: " + rel);
    accessSync(file, constants.R_OK);
    return true;
  }
  try {
    relativePath(rel);
    if (!check(root)) {
      for (const repo of repos)
        if (!check(join(root, repo))) throw new Error("Missing file in repository " + repo + ": " + rel);
    }
  } catch (error) {
    throw new Error(field + ": " + (error as Error).message);
  }
  return rel;
}

/** Decode declarations without executing any of the declared commands. */
export function decodeHarnesses(
  root: string,
  registered: string[],
  raw: unknown,
  source: string,
  field: string,
): Map<string, Effective<Harness>> {
  const entries = record(raw === undefined ? {} : raw, field);
  const result = new Map<string, Effective<Harness>>();
  for (const [id, value] of Object.entries(entries)) {
    const path = field + "." + id;
    if (!instanceId.test(id)) throw new Error("Invalid ID " + path);
    const cfg = record(value, path);
    known(
      cfg,
      ["repos", "description", "entrypoint", "lifecycle", "drift_policy", "cleanup_guarantee", "docs"],
      path,
    );
    const repos = strings(cfg.repos, path + ".repos").map((repo) => canonicalRepoPath(root, repo));
    if (new Set(repos).size !== repos.length || repos.some((repo) => !registered.includes(repo)))
      throw new Error(path + ".repos must name distinct registered repositories");
    const rawLifecycle = record(cfg.lifecycle, path + ".lifecycle");
    known(rawLifecycle, [...lifecycleKeys], path + ".lifecycle");
    const lifecycle: Harness["lifecycle"] = {};
    for (const key of lifecycleKeys) {
      if (!Object.hasOwn(rawLifecycle, key)) continue;
      const argv = rawLifecycle[key];
      const commandPath = path + ".lifecycle." + key;
      if (!Array.isArray(argv) || !argv.length || !argv.every((arg) => typeof arg === "string"))
        throw new Error(commandPath + " must be a nonempty command string array");
      str(argv[0], commandPath + "[0]");
      lifecycle[key] = argv;
    }
    if (!Object.keys(lifecycle).length)
      throw new Error(path + ".lifecycle must declare at least one command");
    const harness: Harness = {
      repos,
      description: str(cfg.description, path + ".description"),
      entrypoint: harnessFile(root, repos, cfg.entrypoint, path + ".entrypoint"),
      lifecycle,
      ...(Object.hasOwn(cfg, "drift_policy") && {
        drift_policy: enumValue(cfg.drift_policy, driftPolicies, path + ".drift_policy"),
      }),
      ...(Object.hasOwn(cfg, "cleanup_guarantee") && {
        cleanup_guarantee: enumValue(cfg.cleanup_guarantee, cleanupGuarantees, path + ".cleanup_guarantee"),
      }),
      ...(Object.hasOwn(cfg, "docs") && { docs: harnessFile(root, repos, cfg.docs, path + ".docs") }),
    };
    result.set(id, { kind: "harness", id, source, value: harness });
  }
  return result;
}

/** Return all declared harnesses, or those covering a normalized registered repository. */
export function selectHarnesses(
  root: string,
  harnesses: ReadonlyMap<string, Effective<Harness>>,
  repos: string[],
  selector?: string,
) {
  if (selector === undefined) return [...harnesses.values()];
  const repo = canonicalRepoPath(root, selector);
  if (!repos.includes(repo)) throw new Error('Unknown repository "' + selector + '"');
  return [...harnesses.values()].filter((entry) => entry.value.repos.includes(repo));
}

export type HarnessItem = Effective<Harness>;
