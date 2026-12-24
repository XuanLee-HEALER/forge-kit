import { isOid, runGit, type GitRunResult } from "./git";

/** Resolve a revision as a commit while leaving ref validation and Git execution policy to callers. */
export function commitRevisionArguments(revision: string) {
  return ["rev-parse", "--verify", "--end-of-options", revision + "^{commit}"];
}

/** Read a revision using normal checkout Git policy, optionally ignoring replace objects. */
export function readCommitRevision(dir: string, revision: string, noReplaceObjects = false) {
  const args = commitRevisionArguments(revision);
  return runGit(dir, noReplaceObjects ? ["--no-replace-objects", ...args] : args);
}

/** Require a successful full lowercase object ID, preserving the original trimmed output contract. */
export function resolvedCommitOid(result: GitRunResult): string | null {
  const oid = result.stdout.trim();
  return result.code || !isOid(oid) ? null : oid;
}
