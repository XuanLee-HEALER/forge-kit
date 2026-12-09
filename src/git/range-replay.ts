import type { Commit, PrScope, ScopedCommit } from "./pr-scope";
import { drift, type ObjectReader } from "./range-objects";

/** Match delivered commits to distinct approved OIDs or their verified replay equivalents. */
export function assignOriginals(reader: ObjectReader, scopes: PrScope[], commits: Commit[]) {
  const originals = new Map<string, ScopedCommit>();
  for (const scope of scopes) {
    for (const commit of scope.commits) originals.set(commit.oid, commit);
  }
  const patches = new Map<string, ScopedCommit[]>();
  for (const commit of originals.values()) {
    if (!commit.patch_id) continue;
    const matches = patches.get(commit.patch_id);
    if (matches) matches.push(commit);
    else patches.set(commit.patch_id, [commit]);
  }
  // An exact raw OID already pins its tree and parents. Recompute patch IDs
  // only when a new OID needs to be tied to a specific approved original.
  const unknown: Commit[] = [];
  const used = new Set<string>();
  for (const commit of commits) {
    if (originals.has(commit.oid)) used.add(commit.oid);
    else if (commit.parents.length === 1) unknown.push(commit);
  }
  const candidatePatches = reader.patchIds(unknown);
  const needed = new Set([...candidatePatches.values()].flatMap((patch) => patches.get(patch) ?? []));
  const originalPatches = reader.patchIds([...needed]);
  const assigned = new Map<string, string>();
  for (const commit of commits) {
    reader.checkBudget();
    if (originals.has(commit.oid)) {
      assigned.set(commit.oid, commit.oid);
      continue;
    }
    if (commit.parents.length > 1) {
      reader.cleanMerge(commit);
      continue;
    }
    if (!commit.parents.length) drift("Commit is outside the approved PR ranges");
    const patch = candidatePatches.get(commit.oid);
    const parent = reader.commit(commit.parents[0]);
    const matches = (patch ? (patches.get(patch) ?? []) : []).filter(
      (original) =>
        originalPatches.get(original.oid) === patch &&
        reader.replay(reader.commit(original.parents[0]).tree, parent.tree, original.tree) === commit.tree,
    );
    if (matches.length !== 1 || used.has(matches[0].oid))
      drift("Commit has no unique unused equivalent in the approved PR ranges");
    assigned.set(commit.oid, matches[0].oid);
    used.add(matches[0].oid);
  }
  // Every used OID came from originals, so equal sizes prove complete coverage.
  if (originals.size !== used.size) drift("Tag history is missing part of an approved PR");
  return assigned;
}

/** Group scopes by the first delivery step at which all original commits are reachable. */
export function inclusionGroups(
  reader: ObjectReader,
  scopes: PrScope[],
  commits: Commit[],
  assigned: Map<string, string>,
) {
  const byOid = new Map(commits.map((commit) => [commit.oid, commit]));
  const delivery = [];
  for (let cursor = commits.at(-1); cursor; cursor = byOid.get(cursor.parents[0])) delivery.push(cursor);
  const seen = new Set<string>();
  const reached = new Set<string>();
  const pending = new Set(scopes);
  const groups: PrScope[][] = [];
  for (const step of delivery.reverse()) {
    reader.checkBudget();
    const walk = [step.oid];
    while (walk.length) {
      const oid = walk.pop()!;
      const entry = byOid.get(oid);
      if (!entry || seen.has(oid)) continue;
      seen.add(oid);
      const original = assigned.get(oid);
      if (original) reached.add(original);
      walk.push(...entry.parents);
    }
    const group = [...pending].filter((scope) => scope.commits.every((commit) => reached.has(commit.oid)));
    if (group.length) groups.push(group);
    for (const scope of group) pending.delete(scope);
  }
  if (pending.size) drift("Delivery path did not incorporate every approved PR");
  return groups;
}

/** Detect identical paths and file/directory prefix conflicts against the other change set. */
function pathOverlap(paths: string[], others: Set<string>) {
  return paths.some((path) => {
    if (others.has(path)) return true;
    for (let split = path.lastIndexOf("/"); split > 0; split = path.lastIndexOf("/", split - 1)) {
      if (others.has(path.slice(0, split))) return true;
    }
    return false;
  });
}

type DeliveryScope = {
  scope: PrScope;
  commits: Set<string>;
  ancestors: Set<string>;
  neighbors: Set<DeliveryScope>;
  overlaps: boolean;
};

/** Recognize scopes with one locked fork and no shared original commits. */
function independentFork(left: DeliveryScope, right: DeliveryScope) {
  if (left.scope.fork !== right.scope.fork) return false;
  for (const oid of left.commits) if (right.commits.has(oid)) return false;
  return true;
}

/** Order related heads by ancestry and isolate changes that can be replayed independently. */
function orderGroup(reader: ObjectReader, group: PrScope[]) {
  const heads = new Set(group.map((scope) => scope.head));
  const ordered: DeliveryScope[] = group.map((scope) => {
    const commits = new Set<string>();
    const ancestors = new Set<string>();
    for (const { oid } of scope.commits) {
      commits.add(oid);
      if (oid !== scope.head && heads.has(oid)) ancestors.add(oid);
    }
    return { scope, commits, ancestors, neighbors: new Set(), overlaps: false };
  });
  function connect(left: DeliveryScope, right: DeliveryScope) {
    left.neighbors.add(right);
    right.neighbors.add(left);
  }
  let disjoint = false;
  for (const [i, left] of ordered.entries()) {
    for (let j = i + 1; j < ordered.length; j++) {
      const right = ordered[j];
      reader.checkBudget();
      const a = left.scope.head,
        b = right.scope.head;
      if (a === b) continue;
      if (left.ancestors.has(b) || right.ancestors.has(a)) {
        connect(left, right);
        continue;
      }
      // Exclude shared original changes before comparing the independent tails.
      const common = reader.tree(independentFork(left, right) ? left.scope.fork : reader.uniqueFork(a, [b]));
      const aPaths = reader.changedPaths(common, reader.tree(a)),
        bPaths = reader.changedPaths(common, reader.tree(b));
      if (pathOverlap(aPaths, new Set(bPaths)) || pathOverlap(bPaths, new Set(aPaths))) {
        left.overlaps = right.overlaps = true;
        connect(left, right);
      } else disjoint = true;
    }
  }
  // Descendants have strictly more approved predecessors than their ancestors.
  const compare = (a: DeliveryScope, b: DeliveryScope) =>
    a.ancestors.size - b.ancestors.size || a.scope.head.localeCompare(b.scope.head);
  ordered.sort(compare);
  if (!ordered.some((item) => item.overlaps))
    return { groups: ordered.map((item) => [item]), byPath: disjoint };

  // Separate components have neither a dependency nor a path overlap. An
  // overlapping component includes its ancestry edges so it can be replayed
  // atomically without moving an ancestor behind its descendant.
  const groups: DeliveryScope[][] = [];
  const pending = new Set(ordered);
  let components = 0;
  for (const item of ordered) {
    if (!pending.delete(item)) continue;
    components++;
    const component = [item];
    for (const member of component) {
      reader.checkBudget();
      for (const neighbor of member.neighbors) {
        if (pending.delete(neighbor)) component.push(neighbor);
      }
    }
    component.sort(compare);
    if (component.some((member) => member.overlaps)) {
      groups.push(component);
    } else {
      for (const member of component) groups.push([member]);
    }
  }
  return { groups, byPath: components > 1 };
}

/** Use the locked fork for the first group and a unique common ancestor for later groups. */
function replayBoundary(reader: ObjectReader, prior: string[], scope: PrScope) {
  return prior.length === 1 ? scope.fork : reader.uniqueFork(scope.head, prior);
}

/** Replay one approved tree change against the accumulated delivery tree. */
function replayScope(reader: ObjectReader, tree: string, boundary: string, scope: PrScope, byPath: boolean) {
  // Independent components compose by path. Disable rename inference so
  // similarity cannot create interactions across different components.
  return reader.replay(reader.tree(boundary), tree, reader.tree(scope.head), byPath);
}

/** Explore feasible dependency-respecting orders, requiring all clean orders to agree. */
function replayOverlaps(
  reader: ObjectReader,
  tree: string,
  prior: string[],
  group: DeliveryScope[],
  byPath: boolean,
) {
  const bits = group.map((_, i) => 1n << BigInt(i));
  const all = (1n << BigInt(group.length)) - 1n;
  const prerequisites = group.map((member) =>
    group.reduce((mask, other, i) => (member.ancestors.has(other.scope.head) ? mask | bits[i] : mask), 0n),
  );
  const relevant = group.map((member) =>
    group.reduce(
      (mask, other, i) => (member !== other && !independentFork(member, other) ? mask | bits[i] : mask),
      0n,
    ),
  );
  const boundaries = group.map(() => new Map<bigint, string>());
  const seen = new Set<string>();
  let result: string | undefined;

  /** Resolve and cache the replay boundary for the heads that can affect this scope. */
  function boundaryAt(i: number, mask: bigint, scope: PrScope) {
    // A head sharing only the locked fork's ancestry cannot contribute a
    // later common ancestor. It need not be part of a merge-base query.
    const affecting = mask & relevant[i];
    let boundary = boundaries[i].get(affecting);
    if (!boundary) {
      const heads = [...prior];
      for (const [j, member] of group.entries()) {
        if (affecting & bits[j]) heads.push(member.scope.head);
      }
      boundary = replayBoundary(reader, heads, scope);
      boundaries[i].set(affecting, boundary);
    }
    return boundary;
  }

  // Equal subsets with the same tree have identical remaining work. Every
  // complete clean order must produce the same tree within the shared deadline.
  function visit(mask: bigint, current: string) {
    reader.checkBudget();
    const key = mask + ":" + current;
    if (seen.has(key)) return;
    seen.add(key);
    if (mask === all) {
      if (result && result !== current) drift("Simultaneous PR changes have ambiguous delivery trees");
      result = current;
      return;
    }
    for (const [i, { scope }] of group.entries()) {
      const bit = bits[i];
      if ((mask & bit) !== 0n || (mask & prerequisites[i]) !== prerequisites[i]) continue;
      const next = replayScope(reader, current, boundaryAt(i, mask, scope), scope, byPath);
      if (next !== null) visit(mask | bit, next);
    }
  }
  visit(0n, tree);
  return result ?? null;
}

/** Compose the ordered groups and reject a group when its changes cannot be replayed cleanly. */
export function expectedTree(reader: ObjectReader, base: string, groups: PrScope[][]) {
  let tree = reader.tree(base);
  const applied = [base];
  for (const group of groups) {
    const { groups: ordered, byPath } = orderGroup(reader, group);
    for (const members of ordered) {
      const replayed =
        members.length === 1
          ? replayScope(
              reader,
              tree,
              replayBoundary(reader, applied, members[0].scope),
              members[0].scope,
              byPath,
            )
          : replayOverlaps(reader, tree, applied, members, byPath);
      if (replayed === null) drift("Approved PR changes cannot be independently reconstructed");
      tree = replayed;
      applied.push(...members.map((member) => member.scope.head));
    }
  }
  return tree;
}
