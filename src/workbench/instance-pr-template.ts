import { canonicalRepoPath } from "./config";
import { known, record, str, strings, type Effective } from "./instance-config";

interface PrTemplate {
  repos: string[];
  title_pattern?: string;
  required_headings?: string[];
  ordered: boolean;
  disallow_draft: boolean;
  guidance?: string;
}

/** Resolve the optional rule and its registered repositories from the same strict YAML snapshot. */
export function resolvePrTemplate(
  root: string,
  { ext, repos, file, loc }: { ext: Record<string, unknown>; repos: string[]; file: string; loc: string },
) {
  if (!Object.hasOwn(ext, "pr_template")) return;
  const registered = new Set(repos.map((repo) => canonicalRepoPath(root, repo)));
  const value = decodePrTemplate(root, ext.pr_template, loc + ".pr_template", registered);
  const item: Effective<PrTemplate> = { kind: "pr_template", id: "default", source: file, value };
  return { item, registered };
}

/** Validate every supplied rule and return literal settings suitable for CLI output. */
function decodePrTemplate(root: string, raw: unknown, field: string, registered: Set<string>): PrTemplate {
  const cfg = record(raw, field);
  known(cfg, ["repos", "title_pattern", "required_headings", "ordered", "disallow_draft", "guidance"], field);
  let repos: string[] = [];
  if (cfg.repos !== undefined) {
    if (!Array.isArray(cfg.repos)) throw new Error(field + ".repos must be an array");
    repos = cfg.repos.map((raw, index) => {
      const path = field + ".repos[" + index + "]";
      const repo = canonicalRepoPath(root, str(raw, path));
      if (!registered.has(repo)) throw new Error(path + " must name a registered repository");
      return repo;
    });
  }
  let titlePattern: string | undefined;
  if (cfg.title_pattern !== undefined) {
    titlePattern = str(cfg.title_pattern, field + ".title_pattern");
    try {
      new RegExp(titlePattern);
    } catch {
      throw new Error(field + ".title_pattern must be a valid regular expression");
    }
  }
  let headings: string[] | undefined;
  if (cfg.required_headings !== undefined) {
    const seen = new Set<string>();
    headings = strings(cfg.required_headings, field + ".required_headings").map((raw, index) => {
      const heading = raw.trim();
      if (seen.has(heading)) throw new Error(field + ".required_headings[" + index + "] repeats a heading");
      seen.add(heading);
      return heading;
    });
  }
  for (const key of ["ordered", "disallow_draft"] as const) {
    if (cfg[key] !== undefined && typeof cfg[key] !== "boolean")
      throw new Error(field + "." + key + " must be a boolean");
  }
  if (cfg.guidance !== undefined && typeof cfg.guidance !== "string")
    throw new Error(field + ".guidance must be a string");
  if (titlePattern === undefined && headings === undefined && cfg.disallow_draft !== true)
    throw new Error(field + " requires title_pattern, required_headings, or disallow_draft: true");
  return {
    repos,
    title_pattern: titlePattern,
    required_headings: headings,
    ordered: cfg.ordered !== false,
    disallow_draft: cfg.disallow_draft === true,
    guidance: cfg.guidance,
  };
}
