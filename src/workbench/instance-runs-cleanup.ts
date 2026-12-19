import { canonicalRepoPath } from "./config";
import { known, readInstanceConfig, record, str, type Effective } from "./instance-config";

interface RepoRunsCleanup {
  min_dir_mb?: number;
  extra_globs: string[];
  protect_globs: string[];
}

export interface RunsCleanup extends RepoRunsCleanup {
  warn_total_mb: number;
  min_dir_mb: number;
  repos: Record<string, RepoRunsCleanup>;
}

const repoFields = ["min_dir_mb", "extra_globs", "protect_globs"];

function threshold(value: unknown, field: string): number | undefined {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new Error(field + " must be a positive integer");
  return value;
}

/** Gathers task-relative POSIX globs and reports invalid members at their field index. */
function globs(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(field + " must be an array");
  return value.map((value, index) => {
    const path = field + "[" + index + "]";
    const pattern = str(value, path);
    if (/^(\/|[a-z]:\/)/i.test(pattern) || pattern.includes("\\") || pattern.split("/").includes(".."))
      throw new Error(path + " must be a relative POSIX glob without parent traversal or backslashes");
    return pattern;
  });
}

function decodeRepoFields(cfg: Record<string, unknown>, field: string): RepoRunsCleanup {
  const minDirMb = threshold(cfg.min_dir_mb, field + ".min_dir_mb");
  return {
    ...(minDirMb !== undefined && { min_dir_mb: minDirMb }),
    extra_globs: globs(cfg.extra_globs, field + ".extra_globs"),
    protect_globs: globs(cfg.protect_globs, field + ".protect_globs"),
  };
}

/** Resolve defaults and registered repository overrides from the instance YAML snapshot. */
export function resolveRunsCleanup(
  root: string,
  snapshot: ReturnType<typeof readInstanceConfig>,
): Effective<RunsCleanup> {
  const field = snapshot.loc + ".runs_cleanup";
  const cfg = snapshot.section("runs_cleanup");
  known(cfg, ["warn_total_mb", ...repoFields, "repos"], field);
  const warnTotalMb = threshold(cfg.warn_total_mb, field + ".warn_total_mb") ?? 1024;
  const global = decodeRepoFields(cfg, field);
  const repos: RunsCleanup["repos"] = Object.create(null);
  if (cfg.repos !== undefined) {
    const reposField = field + ".repos";
    const registered = new Set(snapshot.repos.map((repo) => canonicalRepoPath(root, repo)));
    for (const [key, raw] of Object.entries(record(cfg.repos, reposField))) {
      const path = reposField + "." + key;
      let repo: string;
      try {
        repo = canonicalRepoPath(root, str(key, path));
      } catch (error) {
        throw new Error(path + ": " + (error as Error).message);
      }
      if (!registered.has(repo)) throw new Error(path + " must name a registered repository");
      if (Object.hasOwn(repos, repo)) throw new Error(path + " repeats repository " + repo);
      const entry = record(raw, path);
      known(entry, repoFields, path);
      repos[repo] = decodeRepoFields(entry, path);
    }
  }
  return {
    kind: "runs_cleanup",
    id: "default",
    source: Object.hasOwn(snapshot.ext, "runs_cleanup") ? snapshot.file : "core",
    value: { ...global, warn_total_mb: warnTotalMb, min_dir_mb: global.min_dir_mb ?? 256, repos },
  };
}

/** Load cleanup policy without opening the ledger. Invalid configuration fails before scanning. */
export function loadRunsCleanup(root: string): RunsCleanup {
  return resolveRunsCleanup(root, readInstanceConfig(root)).value;
}
