import type { Commit } from "../../git/pr-scope";
import { type ObjectReader, RangeError as GitRangeError, withObjectReader } from "../../git/range-objects";
import type { ReviewRole } from "../../workbench/config";
import type { ReviewSettings } from "../../workbench/instance";
import { reviewRolesForPaths, reviewTriggerSummary } from "../review-facts/review-policy";
import { reviewCoverageGap, ReviewGitError, type ReviewRange } from "../review-facts/review-range";
import type { VerificationDepth } from "../base/types";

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

interface ReviewSection {
  paths: Set<string>;
  child: Set<string>;
  parentFallback: Interval[];
  childFallback: Interval[];
}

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
      const { sections, byCommit } = reviewSections(graph, active, head);
      const fallback: Interval[][] = [];
      const sources = collectSources(graph, active);
      const configured = new Set(prefixPolicy.keys());
      const reviews = new Map<string, AbsorbedRoleReview>();
      const coverages = new Map<string, Set<string>>();

      function coverageFor(role: string) {
        const cached = coverages.get(role);
        if (cached) return cached;
        const coverage = new Set(sources.get(role) ?? []);
        for (const range of native.get(role) ?? []) {
          for (const oid of graph.coverage(range)) coverage.add(oid);
        }
        coverages.set(role, coverage);
        return coverage;
      }

      function reviewFor(role: string) {
        let review = reviews.get(role);
        if (!review) {
          review = { role, intervals: [], gaps: [], paths: new Set() };
          reviews.set(role, review);
        }
        return review;
      }

      // A role earned on the child cannot stand in for the parent's pre-absorb review.
      function prefixGap(role: string) {
        const ranges = (native.get(role) ?? []).flatMap((range) => {
          if (graph.ancestor(range.head, prefix)) return [range];
          if (
            graph.ancestor(range.base, prefix) &&
            graph.ancestor(prefix, range.head) &&
            !graph.isMergeEdge(range)
          )
            return [{ base: range.base, head: prefix }];
          return [];
        });
        return reviewCoverageGap(ranges, base, prefix, graph.ancestor);
      }

      for (const [role, paths] of prefixPolicy) {
        const review = reviewFor(role);
        review.prefix = prefixGap(role);
        for (const path of paths) review.paths.add(path);
      }
      for (const commit of graph.range(prefix, head)) {
        const edge = graph.edge(commit);
        if (!edge.paths.length) continue;
        const section = byCommit.get(commit.oid);
        const paths =
          edge.parents || !section ? edge.paths : edge.paths.filter((path) => section.paths.has(path));
        const required = roles(policy, paths);
        if (!required.size) {
          if (edge.parents || !section) fallback.push([edge]);
          else if (section.child.has(commit.oid)) section.childFallback.push(edge);
          else section.parentFallback.push(edge);
        }
        for (const [role, paths] of required) {
          configured.add(role);
          const review = reviewFor(role);
          for (const path of paths) review.paths.add(path);
          appendInterval(coverageFor(role).has(edge.head) ? review.intervals : review.gaps, edge);
        }
      }
      for (const section of sections) fallback.push(section.parentFallback, section.childFallback);

      // Each unconfigured section needs one role that covers it end to end.
      const candidates = [...new Set<string>([...native.keys(), ...sources.keys(), ...configured])];
      if (!candidates.length) candidates.push("quality");
      if (prefix !== base && !prefixPolicy.size) {
        const [first, ...others] = candidates;
        const gap = prefixGap(first);
        const coveringRole = gap ? others.find((role) => !prefixGap(role)) : first;
        reviewFor(coveringRole ?? first).prefix = coveringRole ? undefined : gap;
      }
      for (const edges of fallback) {
        if (!edges.length) continue;
        const role = fallbackRole(candidates, edges, coverageFor);
        const review = reviewFor(role);
        const coverage = coverageFor(role);
        for (const edge of edges)
          appendInterval(coverage.has(edge.head) ? review.intervals : review.gaps, edge);
      }
      return { reviews: [...reviews.values()], requiredRoles: [...configured] };
    });
  } catch (error) {
    if (error instanceof GitRangeError) throw new ReviewGitError(error.message);
    throw error;
  }
}

/** Prove each required child role covered the effective child delta using only its own sources. */
export function independentChildReviewGaps(
  dir: string,
  policy: RolePolicy,
  base: string,
  head: string,
  paths: Set<string>,
  sources: AbsorbedReviewRange["sources"],
) {
  return withObjectReader(dir, Date.now() + 10_000, (reader) => {
    const graph = new ReviewGraph(reader, base);
    const required = roles(policy, [...paths]);
    const changes = graph
      .range(base, head)
      .filter((commit) => graph.edge(commit).paths.some((path) => paths.has(path)));
    const byRole = new Map<string, Set<string>>();
    for (const source of sources) {
      if (
        !graph.ancestor(base, source.base) ||
        !graph.ancestor(source.base, source.head) ||
        !graph.ancestor(source.head, head)
      )
        continue;
      const covered = byRole.get(source.role) ?? new Set<string>();
      for (const oid of graph.coverage(source)) covered.add(oid);
      byRole.set(source.role, covered);
    }
    const covers = (role: string) => {
      const covered = byRole.get(role);
      return covered && changes.every(({ oid }) => covered.has(oid));
    };
    if (required.size) return [...required.keys()].filter((role) => !covers(role));
    return [...byRole.keys()].some(covers) ? [] : ["independent review"];
  });
}

/** Compute the paths applicable to an already isolated part of the absorbed history. */
function roles({ settings, repo, depth }: RolePolicy, paths: string[]) {
  return reviewRolesForPaths(settings, depth, repo, paths);
}

/** Keep each increment's net paths and identify commits eligible for child coverage. */
function reviewSections(graph: ReviewGraph, absorbed: AbsorbedReviewRange[], head: string) {
  const byCommit = new Map<string, ReviewSection>();
  const sections: ReviewSection[] = [];
  function add(base: string, head: string, childCommits: Commit[]) {
    if (base === head) return;
    const section = {
      paths: new Set(graph.changedPaths(base, head)),
      child: new Set(childCommits.map(({ oid }) => oid)),
      parentFallback: [],
      childFallback: [],
    };
    sections.push(section);
    for (const { oid } of graph.range(base, head)) {
      if (!byCommit.has(oid)) byCommit.set(oid, section);
    }
  }
  let previous = absorbed[0].old_head;
  for (const proof of absorbed) {
    if (graph.ancestor(previous, proof.old_head)) add(previous, proof.old_head, []);
    add(proof.old_head, proof.new_head, graph.range(proof.child_base, proof.child_head));
    previous = proof.new_head;
  }
  add(previous, head, []);
  return { sections, byCommit };
}

/** Prefer a whole-section pass or suggest the role with the fewest uncovered commits. */
function fallbackRole(candidates: string[], edges: Interval[], coverageFor: (role: string) => Set<string>) {
  let best = candidates[0];
  let smallestGap = Infinity;
  for (const role of candidates) {
    const coverage = coverageFor(role);
    const gap = edges.reduce((count, edge) => count + Number(!coverage.has(edge.head)), 0);
    if (!gap) return role;
    if (gap < smallestGap) {
      best = role;
      smallestGap = gap;
    }
  }
  return best;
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
