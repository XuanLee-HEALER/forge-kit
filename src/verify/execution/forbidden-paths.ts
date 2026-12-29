import { readdirSync } from "node:fs";
import { join } from "node:path";
import { matchesGlob } from "../../shared/path";
import { redactSecrets } from "../../shared/redact";

const globOptions = { posixPath: true, matchNewlines: true };

/** Reject local files, directories and links even when omitted from the Git index or ignored. */
export function checkForbiddenPaths(checkout: string, patterns: readonly string[]): void {
  if (!patterns.length) return;
  const candidates = patterns.map((pattern) => ({
    pattern,
    segments: pattern.replace(/^\.\//, "").split("/"),
  }));
  const violations: string[] = [];
  const pending = [{ path: "", depth: 0, candidates }];
  while (pending.length) {
    const { path, depth, candidates } = pending.pop()!;
    const entries = (() => {
      try {
        return readdirSync(join(checkout, path), { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
        throw new Error(
          redactSecrets(`Cannot check forbidden_paths at ${JSON.stringify(path || ".")}: ${code}`),
        );
      }
    })();
    for (const entry of entries) {
      const relative = path ? path + "/" + entry.name : entry.name;
      if (candidates.some(({ pattern }) => matchesGlob(relative, pattern, true, globOptions)))
        violations.push(relative);
      // A Git directory is metadata; directory symlinks are entries, never traversal roots.
      if (entry.name === ".git" || !entry.isDirectory()) continue;
      const descendants = candidates.filter(({ segments }) => {
        // After a double star, a wildcard may span slash boundaries, so pruning is conservative.
        if (segments.slice(0, depth + 1).some((segment) => segment.includes("**"))) return true;
        return depth + 1 < segments.length && matchesGlob(entry.name, segments[depth], true, globOptions);
      });
      if (descendants.length) pending.push({ path: relative, depth: depth + 1, candidates: descendants });
    }
  }
  if (violations.length)
    throw new Error(
      redactSecrets(
        "Forbidden verification paths (forbidden_paths): " +
          violations
            .sort()
            .map((path) => JSON.stringify(path))
            .join(", "),
      ),
    );
}
