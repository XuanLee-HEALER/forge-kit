import { isOid } from "./git";
import {
  checkDriftMergeConfig,
  DriftError,
  driftGit,
  driftMergeBase,
  driftPath,
  driftPaths,
  driftText,
  sortedPaths,
} from "./drift-git";

/** Parse merge-tree's NUL-framed tree, unmerged paths and typed messages. Never interpret free text. */
export function parseMergeConflicts(bytes: Uint8Array, exitCode: number) {
  const text = driftText(bytes);
  const invalid = () => {
    throw new DriftError("Git drift received malformed merge result");
  };
  if (!text.endsWith("\0") || ![0, 1].includes(exitCode)) return invalid();
  const tokens = text.slice(0, -1).split("\0");
  if (!isOid(tokens[0])) return invalid();
  const end = tokens.indexOf("", 1);
  if (end < 0) return invalid();
  const conflicts = new Set(tokens.slice(1, end).map(driftPath));
  for (let index = end + 1; index < tokens.length; ) {
    const countText = tokens[index++];
    const count = Number(countText);
    if (!/^\d+$/.test(countText) || !Number.isSafeInteger(count) || index + count + 2 > tokens.length)
      return invalid();
    const paths = tokens.slice(index, index + count).map(driftPath);
    index += count;
    const type = tokens[index++];
    if (!type) return invalid();
    index++; // Free-text message may contain arbitrary repository content.
    if (type.startsWith("CONFLICT")) for (const path of paths) conflicts.add(path);
  }
  if ((exitCode === 1) !== conflicts.size > 0) return invalid();
  return sortedPaths(conflicts);
}

/** Simulate a real merge in the private store, preserving both sides of rename conflicts. */
export function driftMergeConflicts(dir: string, store: string, left: string, right: string, base: string) {
  checkDriftMergeConfig(dir);
  const result = driftGit(
    store,
    ["merge-tree", "--write-tree", "--name-only", "-z", "--messages", left, right],
    "simulate merge",
    [0, 1],
    left,
  );
  const paths = parseMergeConflicts(result.bytes, result.code);
  if (!paths.length) return paths;
  // Directory/file conflicts can generate synthetic names. A real path exists in a parent
  // or the merge base; ls-tree includes trees to retain real directory conflict locations.
  const real = new Set<string>();
  for (const commit of [left, right, base]) {
    for (const path of driftPaths(
      driftGit(
        store,
        ["ls-tree", "-r", "-t", "--name-only", "-z", commit, "--", ...paths],
        "identify conflict paths",
      ).bytes,
    ))
      real.add(path);
  }
  const retained = paths.filter((path) => real.has(path));
  if (!retained.length) throw new DriftError("Git drift cannot identify real conflict paths");
  return retained;
}

/** Replay each newly reachable two-parent merge; unrelated parents and octopus merges have no replay proof. */
export function forwardMergeConflicts(
  dir: string,
  store: string,
  ours: string,
  target: string,
  oursFiles: ReadonlySet<string>,
) {
  const output = driftGit(
    store,
    ["rev-list", "--merges", "--parents", ours + ".." + target],
    "read merged history",
  ).text;
  const conflicts = new Set<string>();
  if (!output) return [];
  if (!output.endsWith("\n")) throw new DriftError("Git drift received malformed merged history");
  for (const line of output.slice(0, -1).split("\n")) {
    const parents = line.split(" ");
    if (parents.length < 3 || !parents.every(isOid))
      throw new DriftError("Git drift received malformed merge parents");
    if (parents.length !== 3) continue;
    const [, left, right] = parents;
    const base = driftMergeBase(store, left, right);
    if (!base) continue;
    for (const path of driftMergeConflicts(dir, store, left, right, base))
      if (oursFiles.has(path)) conflicts.add(path);
  }
  return sortedPaths(conflicts);
}
