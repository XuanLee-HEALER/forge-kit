import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { matchesEntrySnapshot } from "../../shared/fs-safe-directory";

/** Protect every matching cache in the newest run-parent groups, including nested matches. */
export function recentCaches(root: string, device: number, patterns: Bun.Glob[], keep: number) {
  const protectedPaths = new Set<string>();
  if (!keep || !patterns.length) return protectedPaths;
  const groups = new Map<string, { newest: number; entries: string[] }>();
  function walk(path: string, inheritedGroup?: string) {
    const stat = lstatSync(path);
    if (stat.dev !== device) throw new Error("Cross-device cache");
    if (stat.isSymbolicLink()) return;
    if (!stat.isDirectory() && !stat.isFile()) throw new Error("Special file");
    let group = inheritedGroup;
    if (path !== root && patterns.some((pattern) => pattern.match(relative(root, path)))) {
      group ??= dirname(path);
      const entry = groups.get(group) ?? { newest: stat.mtimeMs, entries: [] };
      entry.newest = Math.max(entry.newest, stat.mtimeMs);
      entry.entries.push(path);
      groups.set(group, entry);
    }
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) walk(join(path, child), group);
      const current = lstatSync(path);
      if (!current.isDirectory() || !matchesEntrySnapshot(current, stat))
        throw new Error("Recency scope changed");
    }
  }
  walk(root);
  const ranked = [...groups.entries()].sort(
    ([a, x], [b, y]) => y.newest - x.newest || (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const [, group] of ranked.slice(0, keep)) for (const entry of group.entries) protectedPaths.add(entry);
  return protectedPaths;
}
