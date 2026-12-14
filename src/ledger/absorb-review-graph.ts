import type { Commit } from "../git/pr-scope";
import { type ObjectReader, RangeError as GitRangeError, withObjectReader } from "../git/range-objects";
import type { ReviewRole } from "../workbench/config";
import type { ReviewSettings } from "../workbench/instance";
import { reviewRolesForPaths, reviewTriggerSummary } from "./review-policy";
import { reviewCoverageGap, ReviewGitError, type ReviewRange } from "./review-range";
import type { VerificationDepth } from "./types";

interface RolePolicy {
  repo: string;
  depth: VerificationDepth;
  settings?: ReviewSettings;
}

export interface AbsorbedReviewRange {
  old_head: string;
  new_head: string;
  child_base: string;
  child_head: string;
  sources: { role: string; base: string; head: string }[];
}

interface Interval extends ReviewRange {
  parents?: string[];
}

export interface AbsorbedRoleReview {
  role: string;
  intervals: Interval[];
  gaps: Interval[];
  paths: Set<string>;
  prefix?: string;
}

type RangesByRole = Map<string, ReviewRange[]>;

/** Compute coverage from exact historical commit membership, with explicit edges for reviewed merge edits. */
export function absorbedReviewCoverage(
  dir: string,
  policy: RolePolicy,
  base: string,
  head: string,
  native: RangesByRole,
  absorbed: AbsorbedReviewRange[],
  registrationBase = base,
) {
  try {
    return withObjectReader(dir, Date.now() + 10_000, (reader) => {
      const graph = new ReviewGraph(reader, registrationBase);
      const active = absorbed.filter(
        (proof) =>
          graph.ancestor(base, proof.old_head) &&
          graph.ancestor(proof.old_head, proof.new_head) &&
          graph.ancestor(proof.child_base, proof.child_head) &&
          graph.ancestor(proof.child_head, proof.new_head) &&
          graph.ancestor(proof.new_head, head),
      );
      if (!active.length) return;
      const prefix = active[0].old_head;
      const prefixPolicy =
        prefix === base
          ? new Map<ReviewRole, Set<string>>()
          : roles(policy, reader.changedPaths(base, prefix));
      const triggeredPaths = rangeTriggers(graph, active, head);
      const commits = graph.range(prefix, head).map((commit) => {
        const edge = graph.edge(commit);
        const net = triggeredPaths.get(commit.oid);
        const paths = edge.parents || !net ? edge.paths : edge.paths.filter((path) => net.has(path));
        return {
          ...edge,
          roles: edge.paths.length ? roles(policy, paths) : new Map<ReviewRole, Set<string>>(),
        };
      });
      const sources = collectSources(graph, active);
      const configured = new Set([
        ...prefixPolicy.keys(),
        ...commits.flatMap((edge) => [...edge.roles.keys()]),
      ]);
      const candidates = configured.size
        ? configured
        : new Set<string>([...native.keys(), ...sources.keys()]);
      if (!candidates.size) candidates.add("quality");
      const reviews: AbsorbedRoleReview[] = [];
      for (const role of candidates) {
        const coverage = new Set(sources.get(role) ?? []);
        const ranges = native.get(role) ?? [];
        for (const range of ranges) {
          for (const oid of graph.coverage(range)) coverage.add(oid);
        }
        const review: AbsorbedRoleReview = { role, intervals: [], gaps: [], paths: new Set() };
        if (prefix !== base && (!configured.size || prefixPolicy.has(role as ReviewRole))) {
          const prefixRanges = ranges.flatMap((range) => {
            if (graph.ancestor(range.head, prefix)) return [range];
            if (
              graph.ancestor(range.base, prefix) &&
              graph.ancestor(prefix, range.head) &&
              !graph.isMergeEdge(range)
            )
              return [{ base: range.base, head: prefix }];
            return [];
          });
          review.prefix = reviewCoverageGap(prefixRanges, base, prefix, graph.ancestor);
          for (const path of prefixPolicy.get(role as ReviewRole) ?? []) review.paths.add(path);
        }
        for (const edge of commits) {
          if (!edge.paths.length || (configured.size && !edge.roles.has(role as ReviewRole))) continue;
          for (const path of edge.roles.get(role as ReviewRole) ?? []) review.paths.add(path);
          const covered = coverage.has(edge.head);
          appendInterval(covered ? review.intervals : review.gaps, edge);
        }
        reviews.push(review);
      }
      return { reviews, requiredRoles: [...configured] };
    });
  } catch (error) {
    if (error instanceof GitRangeError) throw new ReviewGitError(error.message);
    throw error;
  }
}

/** Compute the paths applicable to an already isolated part of the absorbed history. */
function roles({ settings, repo, depth }: RolePolicy, paths: string[]) {
  return reviewRolesForPaths(settings, depth, repo, paths);
}

/** Match path triggers against the net changes in each absorbed increment and the current tail. */
function rangeTriggers(graph: ReviewGraph, absorbed: AbsorbedReviewRange[], head: string) {
  const pathsByCommit = new Map<string, Set<string>>();
  const ranges = absorbed.map(({ old_head, new_head }) => ({ base: old_head, head: new_head }));
  ranges.push({ base: absorbed.at(-1)!.new_head, head });
  for (const range of ranges) {
    if (range.base === range.head) continue;
    const changed = new Set(graph.changedPaths(range.base, range.head));
    for (const { oid } of graph.range(range.base, range.head)) {
      if (!pathsByCommit.has(oid)) pathsByCommit.set(oid, changed);
    }
  }
  return pathsByCommit;
}

/** Crop each source to its own child delta and the parent increment that absorbed it. */
function collectSources(graph: ReviewGraph, absorbed: AbsorbedReviewRange[]) {
  const byRole = new Map<string, Set<string>>();
  for (const proof of absorbed) {
    const parent = new Set(graph.range(proof.old_head, proof.new_head).map((commit) => commit.oid));
    const child = new Set(graph.range(proof.child_base, proof.child_head).map((commit) => commit.oid));
    for (const source of proof.sources) {
      if (
        !graph.ancestor(proof.child_base, source.base) ||
        !graph.ancestor(source.base, source.head) ||
        !graph.ancestor(source.head, proof.child_head)
      )
        continue;
      const covered = byRole.get(source.role) ?? new Set<string>();
      for (const oid of graph.coverage(source)) {
        if (child.has(oid) && parent.has(oid)) covered.add(oid);
      }
      byRole.set(source.role, covered);
    }
  }
  return byRole;
}

class ReviewGraph {
  private ancestors = new Map<string, boolean>();
  private ranges = new Map<string, Commit[]>();
  private coverageCache = new Map<string, string[]>();

  constructor(
    private reader: ObjectReader,
    private registrationBase: string,
  ) {}

  ancestor = (older: string, newer: string) => {
    if (older === newer) return true;
    const key = older + ":" + newer;
    const entry = this.ancestors.get(key);
    if (entry !== undefined) return entry;
    const result = this.reader.ancestor(older, newer);
    this.ancestors.set(key, result);
    return result;
  };

  /** Load and cache each exact commit range for this readiness calculation. */
  range(base: string, head: string) {
    const key = base + ":" + head;
    let commits = this.ranges.get(key);
    if (!commits) {
      commits = this.reader.range(base, head);
      this.ranges.set(key, commits);
    }
    return commits;
  }

  /** Read paths from fixed version endpoints. */
  changedPaths(base: string, head: string) {
    return this.reader.changedPaths(base, head);
  }

  /** A receipt scoped from one merge parent to the edited merge reviews only that merge edge. */
  coverage({ base, head }: ReviewRange) {
    const key = base + ":" + head;
    const cached = this.coverageCache.get(key);
    if (cached) return cached;
    const commits = this.range(base, head);
    const oids = this.isMergeEdge({ base, head }) ? [head] : commits.map((commit) => commit.oid);
    this.coverageCache.set(key, oids);
    return oids;
  }

  /** The diagnostic's chosen parent identifies the exact merge-resolution receipt. */
  isMergeEdge({ base, head }: ReviewRange) {
    this.range(base, head);
    const target = this.reader.commit(head);
    if (target.parents.length < 2 || !target.parents.includes(base)) return false;
    const edge = this.edge(target);
    return edge.base === base && edge.paths.length > 0;
  }

  /** Use the actual delta for a commit or for a merge that differs from its clean reconstruction. */
  edge(commit: Commit) {
    const { parents, oid: head, tree } = commit;
    if (!parents.length) throw new ReviewGitError("Missing parent for review commit " + head);
    if (parents.length === 1)
      return { base: parents[0], head, paths: this.reader.changedPaths(parents[0], head) };
    const base =
      [...parents]
        .reverse()
        .find((oid) => this.ancestor(this.registrationBase, oid) && this.reader.tree(oid) !== tree) ??
      this.registrationBase;
    const paths =
      parents.length === 2
        ? this.reader.mergeDifference(commit)
        : [...new Set(parents.flatMap((oid) => this.reader.changedPaths(oid, head)))];
    return { base, head, parents, paths };
  }
}

/** Group contiguous linear commits while preserving individual merge fixes as registerable intervals. */
function appendInterval(result: Interval[], edge: Interval) {
  const { base, head, parents } = edge;
  const last = result.at(-1);
  if (!parents && last && !last.parents && last.head === base) last.head = head;
  else result.push({ base, head, ...(parents && { parents }) });
}

/** Format an actionable gap with full Git IDs usable with review-record. */
export function absorbedReviewGaps(review: AbsorbedRoleReview) {
  const trigger = reviewTriggerSummary(review.paths);
  return [
    ...(review.prefix ? [review.role + " " + review.prefix + trigger] : []),
    ...review.gaps.map(
      ({ base, head, parents }) =>
        `${review.role} coverage gap ${base}..${head}${
          parents ? ` (merge resolution; parents ${parents.join(", ")})` : ""
        }${trigger}`,
    ),
  ];
}
