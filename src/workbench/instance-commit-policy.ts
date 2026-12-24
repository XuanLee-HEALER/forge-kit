import { canonicalRepoPath } from "./config";
import { known, record, str, type Effective } from "./instance-config";

export interface CommitPolicy {
  repos: string[];
  subject_pattern?: string;
  max_subject_length?: number;
  guidance?: string;
}

/** Resolve the optional commit policy and registration scope from one strict YAML snapshot. */
export function resolveCommitPolicy(
  root: string,
  { ext, repos, file, loc }: { ext: Record<string, unknown>; repos: string[]; file: string; loc: string },
) {
  if (!Object.hasOwn(ext, "commit_policy")) return;
  const registered = new Set(repos.map((repo) => canonicalRepoPath(root, repo)));
  const value = decodeCommitPolicy(root, ext.commit_policy, loc + ".commit_policy", registered);
  const item: Effective<CommitPolicy> = { kind: "commit_policy", id: "default", source: file, value };
  return { item, registered };
}

/** Validate every supplied field while preserving the literal regex and guidance for inspection. */
function decodeCommitPolicy(
  root: string,
  raw: unknown,
  field: string,
  registered: ReadonlySet<string>,
): CommitPolicy {
  const cfg = record(raw, field);
  known(cfg, ["repos", "subject_pattern", "max_subject_length", "guidance"], field);
  let repos: string[] = [];
  if (cfg.repos !== undefined) {
    if (!Array.isArray(cfg.repos)) throw new Error(field + ".repos must be an array");
    repos = cfg.repos.map((value, index) => {
      const path = field + ".repos[" + index + "]";
      const repo = canonicalRepoPath(root, str(value, path));
      if (!registered.has(repo)) throw new Error(path + " must name a registered repository");
      return repo;
    });
  }
  let pattern: string | undefined;
  if (cfg.subject_pattern !== undefined) {
    pattern = str(cfg.subject_pattern, field + ".subject_pattern");
    try {
      new RegExp(pattern);
    } catch {
      throw new Error(field + ".subject_pattern must be a valid regular expression");
    }
  }
  const max = cfg.max_subject_length;
  if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 500))
    throw new Error(field + ".max_subject_length must be an integer from 1 to 500");
  if (cfg.guidance !== undefined && typeof cfg.guidance !== "string")
    throw new Error(field + ".guidance must be a string");
  if (pattern === undefined && max === undefined)
    throw new Error(field + " requires subject_pattern or max_subject_length");
  return { repos, subject_pattern: pattern, max_subject_length: max, guidance: cfg.guidance };
}
