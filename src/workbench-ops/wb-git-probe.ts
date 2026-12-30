import { checkoutEnvironment, isOid, runGit, runProcess } from "../git/git";
import type { repoOrigin } from "../git/remote";
import type { WorkbenchConfig } from "../workbench/config";

export { readGitWorktrees, type WorktreeInfo } from "../git/worktrees";

export interface OpenPr {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
}

/** Resolve the same integration ref used by status and sweep, preferring origin's default. */
export function defaultGitRef(repoPath: string): string {
  const result = runGit(repoPath, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (result.code === 0 && result.stdout.trim()) return result.stdout.trim();
  if (runGit(repoPath, ["rev-parse", "--verify", "refs/remotes/origin/main"]).code === 0)
    return "origin/main";
  if (runGit(repoPath, ["rev-parse", "--verify", "refs/heads/main"]).code === 0) return "main";
  return "master";
}

/** Protect the integration branch and the instance's configured branch exceptions. */
export function keptGitBranches(branch: string, guard: WorkbenchConfig["guard"]): Set<string> {
  return new Set(
    [branch, "HEAD", ...guard.protected_branches, ...guard.allow_protected_ff].map((ref) =>
      ref.replace(/^refs\/heads\//, ""),
    ),
  );
}

const REF_FORMAT =
  "--format=%(refname)%00%(authoremail:trim)%00%(committerdate:short)%00%(symref)%00%(objectname)";

/** Enumerate exact refs and their ownership data, optionally restricting to integration ancestors. */
export function readGitRefs(repoPath: string, pattern: string, merged?: string) {
  const result = runGit(
    repoPath,
    ["for-each-ref", ...(merged ? ["--merged", merged] : []), REF_FORMAT, pattern],
    10_000,
    true,
  );
  if (result.code !== 0) return null;
  const refs = [];
  for (const line of result.stdout.trimEnd().split("\n")) {
    if (!line) continue;
    const [ref, mail, date, symbolic, sha] = line.split("\0");
    if (!sha || !isOid(sha)) return null;
    refs.push({ ref, mail, date, symbolic, sha });
  }
  return refs;
}

/**
 * Query open PRs across all authors. Protect branches if a hosted PR query is unavailable,
 * truncated, or malformed. Local origins do not have a GitHub PR namespace.
 */
export function queryOpenPrs(
  repoPath: string,
  origin: ReturnType<typeof repoOrigin>,
): { status: "ok"; prs: OpenPr[] } | { status: "no-remote" | "unknown"; prs?: null } {
  if (!origin) return { status: "no-remote" };
  const result = runProcess(
    [
      process.env.FORGE_GH_BIN || "gh",
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "200",
      "--json",
      "number,title,headRefName,baseRefName,isDraft",
      "--repo",
      [origin.host, origin.owner, origin.repo].join("/"),
    ],
    { cwd: repoPath, env: checkoutEnvironment(), timeoutMs: 20_000 },
  );
  if (result.code === 0) {
    try {
      const prs = JSON.parse(result.stdout);
      if (
        Array.isArray(prs) &&
        prs.length < 200 &&
        prs.every((pr) => typeof pr?.headRefName === "string" && pr.headRefName)
      )
        return { status: "ok", prs };
    } catch {
      // Fall through to the protection used when the result is unknown.
    }
  }
  return { status: "unknown", prs: null };
}
