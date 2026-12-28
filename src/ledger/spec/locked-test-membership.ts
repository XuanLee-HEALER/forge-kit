import { join } from "node:path";
import { runGit } from "../../git/git";
import { sha256Hex } from "../../shared/hash";
import { matchesGlob } from "../../shared/path";
import { existsSync } from "../../shared/read-observer";

import type { LockedTestCoverage } from "../base/types";
export type { LockedTestCoverage } from "../base/types";

export const excludedTestDirectories = new Set([".git", "node_modules", ".venv"]);

const literalGlobs = (globs: string[]) => globs.filter((glob) => !/[*?]/.test(glob));

/** A member key may have several repository prefixes after attachment changes. */
export function lockedMemberOwners(key: string, repos: Iterable<string>) {
  const owners = [...repos].filter((repo) => key.startsWith(repo + "/") && key.length > repo.length + 1);
  if (owners.length) return owners;
  // Old snapshots without repository metadata used the first path component.
  const slash = key.indexOf("/");
  return slash > 0 && slash < key.length - 1 ? [key.slice(0, slash)] : [];
}

/** Locate the freeze proof for this repository, branch and canonical checkout. */
export function coverageAtCheckout(
  scopes: LockedTestCoverage[] | undefined,
  repo: string,
  branch: string,
  checkout: string,
) {
  const hash = sha256Hex(checkout);
  return scopes?.find(
    (scope) => scope.repo === repo && scope.branch === branch && scope.checkout_sha256 === hash,
  );
}

/** Prepare one absence proof for reuse while inspecting paths in a frozen attachment. */
export function postFreezeTests(
  coverage: LockedTestCoverage | undefined,
  frozen: Record<string, string>,
  globs: string[],
): (path: string) => boolean {
  if (!coverage) return () => false;
  const literal = literalGlobs(globs);
  const skipped = new Set(coverage.skipped_paths_sha256);
  return (path) => {
    if (
      Object.hasOwn(frozen, coverage.repo + "/" + path) ||
      literal.some((glob) => matchesGlob(path, glob)) ||
      path.split("/").some((part) => excludedTestDirectories.has(part))
    )
      return false;
    if (skipped.size) {
      for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
        if (skipped.has(sha256Hex(path.slice(0, end)))) return false;
      }
    }
    return true;
  };
}

/** Only wildcard matches can be ignored, and existing frozen members retain their protection. */
export function ignorableTestPaths(
  globs: string[],
  repo: string,
  ...locks: (Record<string, string> | undefined)[]
) {
  const literal = literalGlobs(globs);
  return (path: string) =>
    !literal.some((glob) => matchesGlob(path, glob)) &&
    !locks.some((files) => files && Object.hasOwn(files, repo + "/" + path));
}

/** Query one Git root's index and standard excludes using only matched candidates. */
export function ignoredCheckoutPaths(root: string, paths: string[]): ReadonlySet<string> | null {
  if (!paths.length || !existsSync(join(root, ".git"))) return new Set();
  const stdin = Buffer.from(paths.map((path) => "./" + path + "\0").join(""));
  const result = runGit(root, ["check-ignore", "-z", "--stdin"], undefined, true, stdin);
  if (result.stderr || result.termination || result.outputLimitExceeded || result.code > 1) return null;
  if (result.code === 1) return result.stdout === "" ? new Set() : null;
  const rows = result.stdout.split("\0");
  if (rows.pop() !== "" || !rows.length) return null;
  const requested = new Set(paths);
  const ignored = new Set<string>();
  for (const row of rows) {
    const path = row.slice(2);
    if (!row.startsWith("./") || !requested.delete(path)) return null;
    ignored.add(path);
  }
  return ignored;
}
