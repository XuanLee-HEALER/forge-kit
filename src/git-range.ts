import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  checkoutEnvironment,
  isOid,
  offlineGitInvocation,
  runGit,
  runProcess,
  withinProcessDeadline,
} from "./git";
import { checkoutOriginUrls, originUrlsHash } from "./ledger/git-pin";
import { parseGitRemoteRepo } from "./shared/gh-remote";

export function readRangeOrigin(dir: string) {
  const urls = checkoutOriginUrls(dir);
  const fetch = urls && parseGitRemoteRepo(urls[0]);
  const push = urls && parseGitRemoteRepo(urls[1]);
  if (
    !urls ||
    !fetch ||
    !push ||
    fetch.host !== push.host ||
    fetch.owner !== push.owner ||
    fetch.repo !== push.repo
  )
    throw new Error("Expected one effective fetch and push address for the same hosted origin repository");
  return { resource: `${fetch.host}/${fetch.owner}/${fetch.repo}`, hash: originUrlsHash(urls) };
}

export function observeRangeBase(dir: string) {
  const result = runGit(dir, ["ls-remote", "--exit-code", "--refs", "origin", "refs/heads/main"]);
  const [oid, ref] = result.stdout.replace(/\n$/, "").split("\t");
  if (result.code || !isOid(oid) || ref !== "refs/heads/main" || result.stdout !== oid + "\t" + ref + "\n")
    throw new Error("Cannot lock the live origin/main baseline");
  return oid;
}

type Commit = { oid: string; parents: string[]; tree: string };
type ScopedCommit = Commit & { patch_id?: string };

export interface PrScope {
  fork: string;
  head: string;
  tree_diff_sha256: string;
  commits: ScopedCommit[];
}

const maxCommits = 4096;
const maxGitBytes = 32 * 1024 * 1024;
const stableDiffOptions = [
  "-r",
  "-p",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--diff-algorithm=myers",
  "--no-indent-heuristic",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--full-index",
  "--binary",
  "--ignore-submodules=none",
];
type Failure = "budget" | "objects" | "range";
// biome-ignore lint/suspicious/noShadowRestrictedNames: Preserve the exported proof error's constructor name.
export class RangeError extends Error {
  constructor(
    readonly kind: Failure,
    message: string,
  ) {
    super(message);
  }
}

function unavailable(operation: string): never {
  throw new RangeError("objects", "Git evidence unavailable: " + operation);
}

function drift(reason: string): never {
  throw new RangeError("range", reason);
}

function checkBudget(deadline: number) {
  if (Date.now() >= deadline) throw new RangeError("budget", "Git range proof timed out");
}

function git(dir: string, args: string[], deadline: number, stdin?: Uint8Array) {
  checkBudget(deadline);
  const { argv, env } = offlineGitInvocation(dir, args);
  Object.assign(env, {
    GIT_GRAFT_FILE: "/dev/null",
    GIT_ATTR_SOURCE: undefined,
    GIT_DIFF_OPTS: undefined,
    GIT_AUTHOR_NAME: "Forge",
    GIT_AUTHOR_EMAIL: "forge@localhost",
    GIT_AUTHOR_DATE: "@1 +0000",
    GIT_COMMITTER_NAME: "Forge",
    GIT_COMMITTER_EMAIL: "forge@localhost",
    GIT_COMMITTER_DATE: "@1 +0000",
  });
  let bytes: Uint8Array = new Uint8Array();
  const result = runProcess(argv, {
    env,
    stdin,
    maxBuffer: maxGitBytes,
    onOutput: (stdout) => {
      bytes = stdout;
    },
  });
  checkBudget(deadline);
  if (result.termination) throw new RangeError("budget", "Git range proof process interrupted");
  if (result.outputLimitExceeded || bytes.length > maxGitBytes) unavailable(args[0] + " output limit");
  return { ...result, bytes };
}

function checked(result: ReturnType<typeof git>, operation: string) {
  if (result.code) unavailable(operation);
  return result;
}

function oidOutput(result: ReturnType<typeof git>, operation: string) {
  const oid = checked(result, operation).stdout.replace(/\n$/, "");
  if (!isOid(oid)) unavailable(operation);
  return oid;
}

function withObjectReader<T>(dir: string, deadline: number, operation: (reader: ObjectReader) => T): T {
  return withinProcessDeadline(deadline, () => {
    const config = runProcess(
      [
        "git",
        "-C",
        dir,
        "config",
        "--name-only",
        "--get-regexp",
        "^(merge\\.(default|.*\\.(driver|recursive))|diff\\.(external|.*\\.(command|textconv)))$",
      ],
      { env: checkoutEnvironment(), maxBuffer: maxGitBytes },
    );
    checkBudget(deadline);
    if (config.code !== 1 || config.stdout || config.stderr)
      unavailable("unsupported merge or diff configuration");
    const shallow = checked(git(dir, ["rev-parse", "--is-shallow-repository"], deadline), "history boundary");
    if (shallow.stdout !== "false\n") unavailable("shallow history");
    const format = checked(
      git(dir, ["rev-parse", "--show-object-format"], deadline),
      "object format",
    ).stdout.trim();
    if (format !== "sha1" && format !== "sha256") unavailable("unsupported object format");
    const location = checked(
      git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], deadline),
      "object location",
    );
    const objects = realpathSync(location.stdout.replace(/\n$/, ""));
    if (/[\r\n\0\ufffd]/.test(objects)) unavailable("invalid object path");
    const top = checked(git(dir, ["rev-parse", "--show-toplevel"], deadline), "checkout location");
    const worktree = realpathSync(top.stdout.replace(/\n$/, ""));
    const temporaryRoot = realpathSync(tmpdir());
    if (
      [worktree, dirname(objects)].some((path) => {
        const below = relative(path, temporaryRoot);
        return below === "" || (!isAbsolute(below) && below !== ".." && !below.startsWith("../"));
      })
    )
      unavailable("temporary object store must be outside the checkout and Git directory");
    // Keep the caller's config, refs, index and object database out of merge-tree.
    // The bare repository can read existing objects through its alternates file.
    const temp = mkdtempSync(join(temporaryRoot, "forge-git-range-"));
    try {
      checked(
        git(temp, ["init", "--bare", "--template=", "--object-format=" + format], deadline),
        "temporary object store",
      );
      writeFileSync(join(temp, "objects/info/alternates"), objects + "\n", { mode: 0o600 });
      return operation(new ObjectReader(temp, deadline));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

class ObjectReader {
  private commits = new Map<string, Commit>();
  private trees = new Map<string, string>();
  private checkedTrees = new Set<string>();
  private paths = new Map<string, string[]>();
  private replays = new Map<string, string | null>();
  private temporaryCommits = new Map<string, string>();
  private explicitMergeBase = true;

  constructor(
    private dir: string,
    private deadline: number,
  ) {}

  checkBudget() {
    checkBudget(this.deadline);
  }

  private invoke(args: string[], stdin?: Uint8Array) {
    return git(this.dir, args, this.deadline, stdin);
  }

  peelCommit(oid: string) {
    return oidOutput(this.invoke(["rev-parse", "--verify", oid + "^{commit}"]), "local tag target");
  }

  tree(oid: string) {
    const known = this.trees.get(oid);
    if (known) return known;
    const tree =
      this.commits.get(oid)?.tree ??
      oidOutput(this.invoke(["rev-parse", "--verify", oid + "^{tree}"]), "commit tree");
    this.requireTrees([tree]);
    this.trees.set(oid, tree);
    return tree;
  }

  commit(oid: string): Commit {
    const commit = this.commits.get(oid);
    if (!commit) unavailable("commit object was not loaded");
    return commit;
  }

  private loadCommits(oids: string[]) {
    const missing = [...new Set(oids)].filter((oid) => !this.commits.has(oid));
    if (!missing.length) return;
    const result = checked(
      this.invoke(["cat-file", "--batch"], Buffer.from(missing.join("\n") + "\n")),
      "commit objects",
    );
    const bytes = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
    let offset = 0;
    for (const oid of missing) {
      this.checkBudget();
      const headerEnd = bytes.indexOf(10, offset);
      if (headerEnd === -1) unavailable("truncated commit object header");
      const header = bytes.toString("utf8", offset, headerEnd);
      const [found, kind, count, ...extra] = header.split(" ");
      const start = headerEnd + 1,
        end = start + Number(count);
      if (
        found !== oid ||
        kind !== "commit" ||
        !/^\d+$/.test(count) ||
        extra.length ||
        end >= bytes.length ||
        bytes[end] !== 10
      )
        unavailable("missing or malformed commit object");
      const boundary = bytes.indexOf("\n\n", start);
      if (boundary === -1 || boundary >= end) unavailable("malformed commit headers");
      const headers = bytes.toString("utf8", start, boundary).split("\n");
      const tree = headers[0].slice(5);
      const parents = headers.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
      if (!headers[0].startsWith("tree ") || !isOid(tree) || parents.some((parent) => !isOid(parent)))
        unavailable("malformed commit object");
      this.commits.set(oid, { oid, tree, parents });
      offset = end + 1;
    }
    if (offset !== bytes.length) unavailable("unexpected trailing commit objects");
    this.requireTrees(missing.map((oid) => this.commit(oid).tree));
  }

  private requireTrees(trees: string[]) {
    const missing = [...new Set(trees)].filter((tree) => !this.checkedTrees.has(tree));
    if (!missing.length) return;
    const result = checked(
      this.invoke(
        ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        Buffer.from(missing.join("\n") + "\n"),
      ),
      "commit trees",
    );
    if (result.stdout !== missing.map((tree) => tree + " tree\n").join(""))
      unavailable("missing or malformed commit trees");
    for (const tree of missing) this.checkedTrees.add(tree);
  }

  uniqueFork(head: string, others: string[]) {
    return oidOutput(
      this.invoke(["merge-base", "--all", head, ...others]),
      "missing or non-unique merge base",
    );
  }

  ancestor(ancestor: string, target: string) {
    const result = this.invoke(["merge-base", "--is-ancestor", ancestor, target]);
    if (result.code > 1) unavailable("ancestry");
    return result.code === 0;
  }

  range(base: string, head: string): Commit[] {
    const output = checked(
      this.invoke([
        "rev-list",
        "--topo-order",
        "--reverse",
        "--parents",
        "--max-count=" + (maxCommits + 1),
        base + ".." + head,
      ]),
      "full commit range",
    ).stdout.trim();
    const rows = output ? output.split("\n") : [];
    if (rows.length > maxCommits) unavailable("commit range limit");
    const ids = rows.map((row) => {
      const [oid, ...parents] = row.split(" ");
      if (!isOid(oid) || parents.some((parent) => !isOid(parent))) unavailable("malformed history");
      return [oid, ...parents];
    });
    this.loadCommits([base, head, ...ids.flat()]);
    return ids.map(([oid, ...parents]) => {
      const commit = this.commit(oid);
      if (commit.parents.join(" ") !== parents.join(" ")) unavailable("incomplete history");
      return commit;
    });
  }

  private diff(from: string, to: string) {
    return checked(
      this.invoke(["diff-tree", ...stableDiffOptions, "--no-commit-id", from, to, "--"]),
      "stable tree diff",
    ).bytes;
  }

  patchIds(commits: Commit[]) {
    const expected = new Set(
      commits
        .filter(
          (commit) => commit.parents.length === 1 && this.commit(commit.parents[0]).tree !== commit.tree,
        )
        .map((commit) => commit.oid),
    );
    const patches = new Map<string, string>();
    if (!expected.size) return patches;
    const diff = checked(
      this.invoke(
        ["diff-tree", ...stableDiffOptions, "--stdin"],
        Buffer.from([...expected].join("\n") + "\n"),
      ),
      "stable commit diffs",
    ).bytes;
    const output = checked(this.invoke(["patch-id", "--stable"], diff), "stable patch id").stdout;
    for (const row of output.trimEnd().split("\n")) {
      const [patch, oid, ...extra] = row.split(" ");
      if (!isOid(patch) || !expected.delete(oid) || extra.length) unavailable("malformed patch id");
      patches.set(oid, patch);
    }
    if (expected.size) unavailable("incomplete patch ids");
    return patches;
  }

  changedPaths(from: string, to: string) {
    const key = from + ":" + to;
    const cached = this.paths.get(key);
    if (cached) return cached;
    const result = checked(
      this.invoke([
        "diff-tree",
        "-r",
        "--name-only",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
        from,
        to,
        "--",
      ]),
      "changed paths",
    );
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes);
    } catch {
      return unavailable("undecodable changed paths");
    }
    if (decoded && !decoded.endsWith("\0")) unavailable("truncated changed paths");
    const paths = decoded ? decoded.slice(0, -1).split("\0") : [];
    if (paths.includes("")) unavailable("empty changed path");
    this.paths.set(key, paths);
    return paths;
  }

  scope(base: string, head: string): PrScope {
    if (!isOid(base) || !isOid(head)) unavailable("invalid approved HEAD or baseline");
    const fork = this.uniqueFork(head, [base]);
    const from = this.tree(fork),
      to = this.tree(head);
    if (from === to) drift("Approved PR has no tree changes");
    const commits = this.range(fork, head);
    for (const commit of commits) {
      if (!commit.parents.length || commit.parents.length > 2) unavailable("unsupported PR history");
    }
    return {
      fork,
      head,
      tree_diff_sha256: createHash("sha256").update(this.diff(from, to)).digest("hex"),
      commits,
    };
  }

  private mergeResult(result: ReturnType<typeof git>) {
    if (result.code === 1) return null;
    return oidOutput(result, "three-way merge result");
  }

  cleanMerge(commit: Commit) {
    if (
      commit.parents.length !== 2 ||
      this.mergeResult(this.invoke(["merge-tree", "--write-tree", "--no-messages", ...commit.parents])) !==
        commit.tree
    )
      drift("Merge commit contains changes beyond a clean two-parent merge");
  }

  private syntheticCommit(tree: string, parent?: string) {
    const key = [tree, parent].join(":");
    const cached = this.temporaryCommits.get(key);
    if (cached) return cached;
    const oid = oidOutput(
      this.invoke(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Forge range proof"]),
      "temporary replay commit",
    );
    this.temporaryCommits.set(key, oid);
    return oid;
  }

  private replayTrees(base: string, ours: string, theirs: string, byPath: boolean) {
    const command = [
      ...(byPath ? ["-c", "merge.renames=false"] : []),
      "merge-tree",
      "--write-tree",
      "--no-messages",
    ];
    if (this.explicitMergeBase) {
      const result = this.invoke([...command, "--merge-base=" + base, ours, theirs]);
      if (result.code !== 129 || !/unknown option [`']merge-base/.test(result.stderr))
        return this.mergeResult(result);
      this.explicitMergeBase = false;
    }
    // Git versions before --merge-base can use two temporary children
    // of a single synthetic base to run the same three-way merge.
    const parent = this.syntheticCommit(base);
    return this.mergeResult(
      this.invoke([...command, this.syntheticCommit(ours, parent), this.syntheticCommit(theirs, parent)]),
    );
  }

  replay(base: string, ours: string, theirs: string, byPath = false): string | null {
    if (base === ours) return theirs;
    if (base === theirs || ours === theirs) return ours;
    const key = [byPath, base, ours, theirs].join(":");
    if (this.replays.has(key)) return this.replays.get(key)!;
    const tree = this.replayTrees(base, ours, theirs, byPath);
    this.replays.set(key, tree);
    return tree;
  }
}

export function collectPrScope(dir: string, base: string, head: string) {
  return withObjectReader(dir, Date.now() + 10_000, (reader) => {
    const scope = reader.scope(base, head);
    const patches = reader.patchIds(scope.commits);
    const commits = scope.commits.map((commit) => {
      const patch_id = patches.get(commit.oid);
      return patch_id ? { ...commit, patch_id } : commit;
    });
    return { ...scope, commits };
  });
}

function assignOriginals(reader: ObjectReader, scopes: PrScope[], commits: Commit[]) {
  const originals = new Map(
    scopes.flatMap((scope) => scope.commits.map((commit) => [commit.oid, commit] as const)),
  );
  const patches = new Map<string, ScopedCommit[]>();
  for (const commit of originals.values()) {
    if (!commit.patch_id) continue;
    const matches = patches.get(commit.patch_id);
    if (matches) matches.push(commit);
    else patches.set(commit.patch_id, [commit]);
  }
  // An exact raw OID already pins its tree and parents. Recompute patch IDs
  // only when a new OID needs to be tied to a specific approved original.
  const unknown = commits.filter((commit) => commit.parents.length === 1 && !originals.has(commit.oid));
  const candidatePatches = reader.patchIds(unknown);
  const needed = new Set([...candidatePatches.values()].flatMap((patch) => patches.get(patch) ?? []));
  const originalPatches = reader.patchIds([...needed]);
  const assigned = new Map<string, string>();
  const used = new Set(commits.filter((commit) => originals.has(commit.oid)).map((commit) => commit.oid));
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
  if ([...originals.keys()].some((oid) => !used.has(oid)))
    drift("Tag history is missing part of an approved PR");
  return assigned;
}

function inclusionGroups(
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

function independentFork(left: DeliveryScope, right: DeliveryScope) {
  return left.scope.fork === right.scope.fork && ![...left.commits].some((oid) => right.commits.has(oid));
}

function orderGroup(reader: ObjectReader, group: PrScope[]) {
  const heads = new Set(group.map((scope) => scope.head));
  const ordered: DeliveryScope[] = group.map((scope) => {
    const commits = new Set(scope.commits.map((commit) => commit.oid));
    const ancestors = new Set([...commits].filter((oid) => oid !== scope.head && heads.has(oid)));
    return { scope, commits, ancestors, neighbors: new Set(), overlaps: false };
  });
  function connect(left: DeliveryScope, right: DeliveryScope) {
    left.neighbors.add(right);
    right.neighbors.add(left);
  }
  let disjoint = false;
  for (const [i, left] of ordered.entries()) {
    for (const right of ordered.slice(i + 1)) {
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

function replayBoundary(reader: ObjectReader, prior: string[], scope: PrScope) {
  return prior.length === 1 ? scope.fork : reader.uniqueFork(scope.head, prior);
}

function replayScope(reader: ObjectReader, tree: string, boundary: string, scope: PrScope, byPath: boolean) {
  // Independent components compose by path. Disable rename inference so
  // similarity cannot create interactions across different components.
  return reader.replay(reader.tree(boundary), tree, reader.tree(scope.head), byPath);
}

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

  function boundaryAt(i: number, mask: bigint, scope: PrScope) {
    // A head sharing only the locked fork's ancestry cannot contribute a
    // later common ancestor. It need not be part of a merge-base query.
    const affecting = mask & relevant[i];
    let boundary = boundaries[i].get(affecting);
    if (!boundary) {
      const heads = group.filter((_, j) => (affecting & bits[j]) !== 0n).map((member) => member.scope.head);
      boundary = replayBoundary(reader, [...prior, ...heads], scope);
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

function expectedTree(reader: ObjectReader, base: string, groups: PrScope[][]) {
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

export function proveTagRange(dir: string, tag: string, base: string, scopes: PrScope[], deadline: number) {
  return withObjectReader(dir, deadline, (reader) => {
    const ref = "refs/tags/" + tag;
    const object = oidOutput(
      git(dir, ["show-ref", "--verify", "--hash", ref], deadline),
      "exact local tag ref",
    );
    const target = reader.peelCommit(object);
    if (!isOid(base)) unavailable("invalid locked baseline");
    if (!reader.ancestor(base, target)) drift("Tag target does not descend from the locked main baseline");
    if (!scopes.length) unavailable("missing approved PR scopes");
    for (const locked of scopes) {
      const current = reader.scope(base, locked.head);
      if (
        locked.fork !== current.fork ||
        locked.tree_diff_sha256 !== current.tree_diff_sha256 ||
        locked.commits.length !== current.commits.length ||
        locked.commits.some(
          (c, j) =>
            c.oid !== current.commits[j].oid ||
            c.tree !== current.commits[j].tree ||
            c.parents.join(" ") !== current.commits[j].parents.join(" "),
        )
      )
        unavailable("locked PR scope does not match the local objects");
    }
    const commits = reader.range(base, target);
    const assigned = assignOriginals(reader, scopes, commits);
    const groups = inclusionGroups(reader, scopes, commits, assigned);
    if (expectedTree(reader, base, groups) !== reader.tree(target))
      drift("Tag target tree does not preserve the approved PR changes");
    if (
      oidOutput(git(dir, ["show-ref", "--verify", "--hash", ref], deadline), "exact local tag ref") !== object
    )
      drift("Local tag target changed during the proof");
  });
}
