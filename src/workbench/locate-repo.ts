import { join, resolve } from "node:path";
import { runGit } from "../git/git";
import { relativePathWithin } from "../shared/fs-safe";
import { existsSync, realpathSync } from "../shared/read-observer";
import { parseYamlFile } from "./config";

export interface RepoLocation {
  repo: string;
  repoRoot: string;
  checkoutDir: string;
  worktree: string | null;
  branch: string;
  headSha: string | null;
  isDetached: boolean;
}

/**
 * Locate git repo identity for any path, INCLUDING detached/external worktrees
 * (such as a temporary checkout created via `git worktree add --detach`)
 * as long as the canonical main repo checkout lives inside workbenchRoot.
 * Callers with a validated configuration can supply its canonical registrations.
 */
export function locateRepo(
  workbenchRoot: string,
  targetPath: string,
  registeredRepos?: ReadonlySet<string>,
): RepoLocation | null {
  if (!targetPath || !existsSync(targetPath)) return null;
  let canonicalRoot: string;
  let canonicalTarget: string;
  try {
    canonicalRoot = realpathSync(workbenchRoot);
    canonicalTarget = realpathSync(targetPath);
  } catch {
    return null;
  }

  const info = runGit(
    canonicalTarget,
    ["rev-parse", "--show-toplevel", "--git-common-dir", "--abbrev-ref", "HEAD"],
    3000,
  );
  if (info.code !== 0) return null;
  // Strip ONLY line endings (never `.trim()`, which would truncate valid trailing NBSP in branch/dir names!)
  const lines = info.stdout.replace(/\n$/, "").split("\n");
  if (lines.length !== 3) return null;

  let top: string;
  let common: string;
  try {
    top = realpathSync(lines[0]);
    const commonRaw = lines[1];
    common = realpathSync(commonRaw.startsWith("/") ? commonRaw : resolve(canonicalTarget, commonRaw));
  } catch {
    return null;
  }

  const mainCheckout = resolve(common, "..");

  // A host checkout also owns its linked worktrees, but is a business repository only by explicit opt-in.
  const relMain = relativePathWithin(canonicalRoot, mainCheckout);
  if (relMain === null || relMain.startsWith("..")) return null;
  if (!relMain) {
    if (registeredRepos) {
      if (common !== join(canonicalRoot, ".git") || !registeredRepos.has(".")) return null;
    } else {
      const config = parseYamlFile<{ repos?: unknown }>(join(canonicalRoot, ".workbench/workbench.yaml"));
      if (
        common !== join(canonicalRoot, ".git") ||
        !Array.isArray(config?.repos) ||
        !config.repos.some((repo) => repo === "." || repo === "./")
      )
        return null;
    }
  }

  const branch = lines[2];
  const headRes = runGit(top, ["rev-parse", "HEAD"], 3000);
  const headSha = headRes.code === 0 ? headRes.stdout.trim() : null;

  return {
    repo: relMain || ".",
    repoRoot: mainCheckout,
    checkoutDir: top,
    worktree: top !== mainCheckout ? top : null,
    branch,
    headSha,
    isDetached: branch === "HEAD",
  };
}
