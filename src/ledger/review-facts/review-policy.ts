import type { ReviewRole } from "../../workbench/config";
import { offlineGitInvocation, runProcess } from "../../git/git";
import type { ReviewSettings } from "../../workbench/instance";
import { matchesGlob } from "../../shared/path";
import { ReviewGitError } from "./review-range";
import type { VerificationDepth } from "../base/types";

function changedPaths(dir: string, base: string, head: string): string[] {
  const { argv, env } = offlineGitInvocation(dir, [
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-relative",
    "--no-color",
    "--ignore-submodules=none",
    "-O/dev/null",
    "--name-only",
    "-z",
    base,
    head,
    "--",
  ]);
  let output = "";
  const result = runProcess(argv, {
    env,
    maxBuffer: 32 * 1024 * 1024,
    onOutput: (bytes) => {
      output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    },
  });
  if (result.code !== 0 || (output && !output.endsWith("\0")))
    throw new ReviewGitError("Cannot read changed paths for the task baseline and delivery HEAD");
  const paths = output ? output.slice(0, -1).split("\0") : [];
  if (paths.includes(""))
    throw new ReviewGitError("Cannot read changed paths for the task baseline and delivery HEAD");
  return paths;
}

export function requiredReviewRoles(
  settings: ReviewSettings | undefined,
  depth: VerificationDepth,
  repo: string,
  dir: string,
  base: string,
  head: string,
  treesChanged: boolean,
) {
  return reviewRolesForPaths(
    settings,
    depth,
    repo,
    treesChanged && settings?.role_triggers?.some((rule) => !rule.repos?.length || rule.repos.includes(repo))
      ? changedPaths(dir, base, head)
      : [],
  );
}

/** Apply configured depth and role triggers to paths already proved from fixed Git objects. */
export function reviewRolesForPaths(
  settings: ReviewSettings | undefined,
  depth: VerificationDepth,
  repo: string,
  paths: string[],
) {
  const rolesByDepth = settings?.required_roles;
  const depthRoles = depth === "full" ? rolesByDepth?.full : (rolesByDepth?.targeted ?? rolesByDepth?.light);
  const roles = new Map<ReviewRole, Set<string>>();
  for (const role of depthRoles ?? []) roles.set(role, new Set());
  if (!paths.length) return roles;

  const rules = settings?.role_triggers?.filter((rule) => !rule.repos?.length || rule.repos.includes(repo));
  if (!rules?.length) return roles;
  // Git paths can contain newlines, including inside directory names.
  const matches = (path: string, glob: string) => matchesGlob(path, glob, false, { matchNewlines: true });
  for (const { role, globs } of rules) {
    let matching = roles.get(role);
    for (const path of paths) {
      if (!globs.some((glob) => matches(path, glob) || (repo !== "." && matches(repo + "/" + path, glob))))
        continue;
      if (!matching) {
        matching = new Set();
        roles.set(role, matching);
      }
      matching.add(path);
    }
  }
  return roles;
}

export function reviewTriggerSummary(paths: Set<string>): string {
  if (!paths.size) return "";
  const shown = [...paths]
    .sort()
    .slice(0, 5)
    .map((path) => JSON.stringify(path.length <= 120 ? path : path.slice(0, 119) + "…"));
  const omitted = paths.size - shown.length;
  return " (triggered by " + shown.join(", ") + (omitted ? `, +${omitted} more` : "") + ")";
}
