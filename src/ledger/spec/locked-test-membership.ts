import { sha256Hex } from "../../shared/hash";
import { matchesGlob } from "../../shared/path";

export type LockedTestCoverage = {
  repo: string;
  branch: string;
  checkout_sha256: string;
  skipped_paths_sha256: string[];
};

export const excludedTestDirectories = new Set([".git", "node_modules", ".venv"]);

/** Check every ancestor entry against the paths the freeze could not traverse. */
function skippedPath(path: string, skipped: string[]) {
  if (!skipped.length) return false;
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
    if (skipped.includes(sha256Hex(path.slice(0, end)))) return true;
  }
  return false;
}

/** Prove absence at freeze only for a covered attachment and an enumerated, nonliteral path. */
export function isPostFreezeTest(
  coverage: LockedTestCoverage | undefined,
  frozen: Record<string, string>,
  globs: string[],
  path: string,
): boolean {
  return (
    coverage !== undefined &&
    !Object.hasOwn(frozen, coverage.repo + "/" + path) &&
    !globs.some((glob) => !/[*?]/.test(glob) && matchesGlob(path, glob)) &&
    !path.split("/").some((component) => excludedTestDirectories.has(component)) &&
    !skippedPath(path, coverage.skipped_paths_sha256)
  );
}
