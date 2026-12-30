import { existsSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { runGit } from "./git";

export interface WorktreeInfo {
  path: string;
  relPath: string;
  branch: string | null;
  prunable: boolean;
}

/** Read worktree paths literally, returning null if Git could not establish occupancy. */
export function readGitWorktrees(
  root: string,
  repoPath: string,
  onRegisteredPath?: (path: string) => void,
): Array<WorktreeInfo & { locked: boolean }> | null {
  const result = runGit(repoPath, ["worktree", "list", "--porcelain", "-z"]);
  if (result.code !== 0) return null;
  const worktrees = [];
  let current: (WorktreeInfo & { locked: boolean }) | undefined;
  for (const field of result.stdout.split("\0")) {
    if (field.startsWith("worktree ")) {
      const rawPath = field.slice(9);
      onRegisteredPath?.(rawPath);
      const path = existsSync(rawPath) ? realpathSync(rawPath) : rawPath;
      current = { path, relPath: relative(root, path), branch: null, prunable: false, locked: false };
    } else if (current) {
      if (field.startsWith("branch refs/heads/")) current.branch = field.slice("branch refs/heads/".length);
      else if (field === "prunable" || field.startsWith("prunable ")) current.prunable = true;
      else if (field === "locked" || field.startsWith("locked ")) current.locked = true;
      else if (!field) {
        worktrees.push(current);
        current = undefined;
      }
    }
  }
  return worktrees.length ? worktrees : null;
}
