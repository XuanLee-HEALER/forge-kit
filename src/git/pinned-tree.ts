import { existsSync, readdirSync } from "../shared/read-observer";
import { join } from "node:path";
import { runGit } from "./git";
import { matchesGlob } from "../shared/path";
export type IsolatedTreeEntry = { mode: string; oid?: string; source?: string };
export type LockedTreeEntry = { path: string; mode: string; oid: string };
export type LockedGitlinks = Record<string, LockedTreeEntry[]>;

// Expand gitlinks at the exact revision pinned by the parent. All reads stay local.
export function* treeEntries(
  dir: string,
  rev: string,
  globs: string[],
  repo: string,
  capture?: LockedGitlinks,
  archivedCache?: LockedGitlinks,
  uninitialized?: Set<string>,
  prefix = "",
  literalPaths?: Set<string>,
): Generator<LockedTreeEntry> {
  const roots = literalPaths && [
    ...new Set(
      [...literalPaths]
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length).split("/")[0]),
    ),
  ];
  const tree = runGit(
    dir,
    [
      "--no-replace-objects",
      "--literal-pathspecs",
      "ls-tree",
      "-rz",
      "--full-tree",
      rev,
      ...(roots ? ["--", ...roots] : []),
    ],
    10_000,
    true,
  );
  if (tree.code) throw new Error("Cannot inspect locked tests at " + rev);
  for (const row of tree.stdout.split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const rel = row.slice(tab + 1);
    const [mode, , oid] = row.slice(0, tab).split(" ");
    const path = prefix + rel;
    if (mode === "160000") {
      const reachable = literalPaths
        ? [...literalPaths].some((file) => file.startsWith(path + "/"))
        : globs.some((glob) => {
            const pattern = glob.replace(/\\/g, "/").replace(/^\.\//, "").split("/");
            if (pattern.length === 1) return true;
            const parts = path.split("/");
            for (let i = 0; i < parts.length; i++) {
              if (pattern[i]?.includes("**")) return true;
              if (!pattern[i] || !matchesGlob(parts[i], pattern[i])) return false;
            }
            return pattern.length > parts.length;
          });
      if (!reachable) continue;
      const child = join(dir, rel);
      const key = JSON.stringify([repo, path, oid]);
      const emptyCheckout = !existsSync(child) || !readdirSync(child).length;
      if (emptyCheckout) uninitialized?.add(path + "/");
      if (archivedCache && !existsSync(join(child, ".git")) && Object.hasOwn(archivedCache, key)) {
        yield* archivedCache[key];
        continue;
      }
      let objects = child;
      if (!existsSync(join(child, ".git"))) {
        const stored = runGit(
          dir,
          ["rev-parse", "--path-format=absolute", "--git-path", "modules/" + rel],
          10_000,
          true,
        );
        if (!archivedCache || stored.code || !existsSync(stored.stdout.replace(/\n$/, ""))) {
          throw new Error("Initialize submodule to verify locked tests: " + path);
        }
        objects = stored.stdout.replace(/\n$/, "");
      }
      const entries = treeEntries(
        objects,
        oid,
        globs,
        repo,
        capture,
        archivedCache,
        uninitialized,
        path + "/",
        literalPaths,
      );
      if (capture) capture[key] = [];
      for (const entry of entries) {
        if (capture && globs.some((glob) => matchesGlob(entry.path, glob))) capture[key].push(entry);
        yield entry;
      }
    } else if (!literalPaths || literalPaths.has(path)) yield { path, mode, oid };
  }
}

// Exact paths use the same parent-pinned object traversal as frozen test globs.
export function pinnedTreeFiles(dir: string, revision: string, paths: string[]) {
  const files = new Map<string, LockedTreeEntry>();
  if (paths.length) {
    for (const entry of treeEntries(
      dir,
      revision,
      [],
      "",
      undefined,
      undefined,
      undefined,
      "",
      new Set(paths),
    ))
      files.set(entry.path, entry);
  }
  return files;
}
