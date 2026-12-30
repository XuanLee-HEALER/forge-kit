import {
  checkDriftRepository,
  driftChangedPaths,
  DriftError,
  driftMergeBase,
  driftStats,
  isDriftAncestor,
  resolveDriftCommit,
  sortedPaths,
  withDriftObjects,
  validateDriftRevision,
  type DriftStat,
} from "./drift-git";
import { driftMergeConflicts, forwardMergeConflicts } from "./drift-merge";

export type DriftVerdict = "benign_drift" | "overlap_needs_scoping" | "conflict_reverify" | "not_ancestor";
export interface GitDriftOptions {
  ours: string;
  target: string;
  base?: string;
  mode?: "forward" | "integrate";
  taskBase?: () => string | undefined;
}
export interface GitDriftResult {
  verdict: DriftVerdict;
  ours_files: string[];
  theirs_files: string[];
  conflict_files: string[];
  overlap_files: string[];
  disjoint_theirs_files: string[];
  scoping_context: {
    conflict_files: string[];
    overlap_files: string[];
    files: { path: string; ours: DriftStat; theirs: DriftStat }[];
  } | null;
}

function emptyResult(): GitDriftResult {
  return {
    verdict: "not_ancestor",
    ours_files: [],
    theirs_files: [],
    conflict_files: [],
    overlap_files: [],
    disjoint_theirs_files: [],
    scoping_context: null,
  };
}

/** Analyze immutable commit ranges, with lazy attachment lookup and no writes to the source repository. */
export function analyzeGitDrift(dir: string, options: GitDriftOptions): GitDriftResult {
  const mode = options.mode ?? "forward";
  if (mode !== "forward" && mode !== "integrate") throw new DriftError("Invalid Git drift mode");
  checkDriftRepository(dir);
  const ours = resolveDriftCommit(dir, options.ours, "ours");
  const target = resolveDriftCommit(dir, options.target, "target");
  if (options.base !== undefined) validateDriftRevision(options.base, "base");
  if (mode === "forward" && !isDriftAncestor(dir, ours, target)) return emptyResult();
  const suppliedBase = options.base === undefined ? undefined : resolveDriftCommit(dir, options.base, "base");
  const mergeBase = mode === "integrate" ? driftMergeBase(dir, ours, target) : ours;
  if (!mergeBase) throw new DriftError("Git drift requires a common ancestor");
  const taskBase = suppliedBase === undefined ? options.taskBase?.() : undefined;
  const resolvedTaskBase =
    taskBase === undefined ? undefined : resolveDriftCommit(dir, taskBase, "task base");
  if (resolvedTaskBase !== taskBase) throw new DriftError("Git drift task baseline must be a full commit ID");
  const base = suppliedBase ?? resolvedTaskBase ?? (mode === "integrate" ? mergeBase : undefined);
  if (!base) throw new DriftError("Git drift requires --base or --task");
  return withDriftObjects(dir, (store) => {
    const oursFiles = driftChangedPaths(store, base, ours);
    const theirsFiles = driftChangedPaths(store, mergeBase, target);
    const oursSet = new Set(oursFiles);
    const conflictFiles =
      mode === "integrate"
        ? driftMergeConflicts(store, ours, target, mergeBase)
        : forwardMergeConflicts(store, ours, target, oursSet);
    const conflictSet = new Set(conflictFiles);
    const overlapFiles = theirsFiles.filter((path) => oursSet.has(path) && !conflictSet.has(path));
    const disjoint = theirsFiles.filter((path) => !oursSet.has(path) && !conflictSet.has(path));
    const relevant = sortedPaths([...conflictFiles, ...overlapFiles]);
    const verdict = conflictFiles.length
      ? "conflict_reverify"
      : overlapFiles.length
        ? "overlap_needs_scoping"
        : "benign_drift";
    let context: GitDriftResult["scoping_context"] = null;
    if (relevant.length) {
      const oursStats = driftStats(store, base, ours);
      const theirsStats = driftStats(store, mergeBase, target);
      const zero = { added: 0, deleted: 0 };
      context = {
        conflict_files: conflictFiles,
        overlap_files: overlapFiles,
        files: relevant.map((path) => ({
          path,
          ours: oursStats.get(path) ?? zero,
          theirs: theirsStats.get(path) ?? zero,
        })),
      };
    }
    return {
      verdict,
      ours_files: oursFiles,
      theirs_files: theirsFiles,
      conflict_files: conflictFiles,
      overlap_files: overlapFiles,
      disjoint_theirs_files: disjoint,
      scoping_context: context,
    };
  });
}
