import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { isOid, offlineGitInvocation, runGit, runProcess, withinProcessDeadline } from "./git";
import { checkoutOriginUrls, originUrlsHash } from "./ledger/git-pin";
import { parseGitRemoteRepo } from "./shared/gh-remote";

export function readRangeOrigin(dir: string) {
  const urls = checkoutOriginUrls(dir);
  const fetch = urls && parseGitRemoteRepo(urls[0]);
  const push = urls && parseGitRemoteRepo(urls[1]);
  if (!urls || !fetch || !push || fetch.host !== push.host || fetch.owner !== push.owner || fetch.repo !== push.repo)
    throw Error("Expected one effective fetch and push address for the same hosted origin repository");
  return { resource: `${fetch.host}/${fetch.owner}/${fetch.repo}`, hash: originUrlsHash(urls) };
}

export function observeRangeBase(dir: string) {
  const result = runGit(dir, ["ls-remote", "--exit-code", "--refs", "origin", "refs/heads/main"]);
  const [oid, ref] = result.stdout.replace(/\n$/, "").split("\t");
  if (result.code || !isOid(oid) || ref !== "refs/heads/main" || result.stdout !== oid + "\t" + ref + "\n")
    throw Error("Cannot lock the live origin/main baseline");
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
type Failure = "budget" | "objects" | "range";
export class RangeError extends Error {
  constructor(readonly kind: Failure, message: string) { super(message); }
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
  Object.assign(env, { GIT_GRAFT_FILE: "/dev/null", GIT_ATTR_SOURCE: undefined, GIT_DIFF_OPTS: undefined,
    GIT_AUTHOR_NAME: "Forge", GIT_AUTHOR_EMAIL: "forge@localhost", GIT_AUTHOR_DATE: "@1 +0000",
    GIT_COMMITTER_NAME: "Forge", GIT_COMMITTER_EMAIL: "forge@localhost", GIT_COMMITTER_DATE: "@1 +0000" });
  let bytes: Uint8Array = new Uint8Array();
  const result = runProcess(argv, { env, stdin, onOutput: stdout => { bytes = stdout; } });
  checkBudget(deadline);
  if (result.termination) throw new RangeError("budget", "Git range proof process interrupted");
  if (bytes.length > maxGitBytes) unavailable(args[0] + " output limit");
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
    const config = runGit(dir, ["config", "--get-regexp", "^(merge\\.(default|.*\\.(driver|recursive))|diff\\.(external|.*\\.(command|textconv)))$"]);
    checkBudget(deadline);
    if (config.code !== 1) unavailable("unsupported merge or diff configuration");
    const shallow = checked(git(dir, ["rev-parse", "--is-shallow-repository"], deadline), "history boundary");
    if (shallow.stdout !== "false\n") unavailable("shallow history");
    const format = checked(git(dir, ["rev-parse", "--show-object-format"], deadline), "object format").stdout.trim();
    if (format !== "sha1" && format !== "sha256") unavailable("unsupported object format");
    const location = checked(git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], deadline), "object location");
    const objects = realpathSync(location.stdout.replace(/\n$/, ""));
    if (/[\r\n\0\ufffd]/.test(objects)) unavailable("invalid object path");
    const top = checked(git(dir, ["rev-parse", "--show-toplevel"], deadline), "checkout location");
    const worktree = realpathSync(top.stdout.replace(/\n$/, ""));
    const temporaryRoot = realpathSync(tmpdir());
    if ([worktree, dirname(objects)].some(path => {
      const below = relative(path, temporaryRoot);
      return below === "" || !isAbsolute(below) && below !== ".." && !below.startsWith("../");
    })) unavailable("temporary object store must be outside the checkout and Git directory");
    // Keep the caller's config, refs, index and object database out of merge-tree.
    // The bare repository can read existing objects through its alternates file.
    const temp = mkdtempSync(join(temporaryRoot, "forge-git-range-"));
    try {
      checked(git(temp, ["init", "--bare", "--template=", "--object-format=" + format], deadline), "temporary object store");
      writeFileSync(join(temp, "objects/info/alternates"), objects + "\n", { mode: 0o600 });
      return operation(new ObjectReader(temp, deadline));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

class ObjectReader {
  private commits = new Map<string, Commit>();
  private patches = new Map<string, string>();
  private replays = new Map<string, string | null>();
  private temporaryCommits = new Map<string, string>();
  private explicitMergeBase = true;

  constructor(private dir: string, private deadline: number) {}

  checkBudget() { checkBudget(this.deadline); }

  private invoke(args: string[], stdin?: Uint8Array) { return git(this.dir, args, this.deadline, stdin); }

  peelCommit(oid: string) {
    return oidOutput(this.invoke(["rev-parse", "--verify", oid + "^{commit}"]), "local tag target");
  }

  tree(oid: string) { return oidOutput(this.invoke(["rev-parse", "--verify", oid + "^{tree}"]), "commit tree"); }

  commit(oid: string): Commit {
    const cached = this.commits.get(oid);
    if (cached) return cached;
    const result = checked(this.invoke(["cat-file", "commit", oid]), "commit object");
    const headers = result.stdout.split("\n\n", 1)[0].split("\n");
    const tree = headers[0].slice(5);
    const parents = headers.filter(line => line.startsWith("parent ")).map(line => line.slice(7));
    if (!headers[0].startsWith("tree ") || !isOid(tree) || parents.some(parent => !isOid(parent)))
      unavailable("malformed commit object");
    const commit = { oid, tree, parents };
    this.commits.set(oid, commit);
    return commit;
  }

  uniqueFork(head: string, others: string[]) {
    return oidOutput(this.invoke(["merge-base", "--all", head, ...others]), "missing or non-unique merge base");
  }

  ancestor(ancestor: string, target: string) {
    const result = this.invoke(["merge-base", "--is-ancestor", ancestor, target]);
    if (result.code > 1) unavailable("ancestry");
    return result.code === 0;
  }

  range(base: string, head: string): Commit[] {
    const output = checked(this.invoke(["rev-list", "--topo-order", "--reverse", "--parents",
      "--max-count=" + (maxCommits + 1), base + ".." + head]), "full commit range").stdout.trim();
    const rows = output ? output.split("\n") : [];
    if (rows.length > maxCommits) unavailable("commit range limit");
    return rows.map(row => {
      const [oid, ...parents] = row.split(" ");
      if (!isOid(oid) || parents.some(parent => !isOid(parent))) unavailable("malformed history");
      const commit = this.commit(oid);
      if (commit.parents.join(" ") !== parents.join(" ")) unavailable("incomplete history");
      return commit;
    });
  }

  private diff(from: string, to: string) {
    return checked(this.invoke(["diff-tree", "-r", "-p", "--no-commit-id", "--no-renames",
      "--no-color", "--no-ext-diff", "--no-textconv", "--diff-algorithm=myers", "--no-indent-heuristic",
      "--src-prefix=a/", "--dst-prefix=b/", "--full-index", "--binary", "--ignore-submodules=none",
      from, to, "--"]), "stable tree diff").bytes;
  }

  patchId(commit: Commit) {
    const parent = this.commit(commit.parents[0]);
    if (parent.tree === commit.tree) return;
    const key = parent.tree + ":" + commit.tree;
    const cached = this.patches.get(key);
    if (cached) return cached;
    const diff = this.diff(parent.tree, commit.tree);
    const output = checked(this.invoke(["patch-id", "--stable"], diff), "stable patch id").stdout;
    const [patchId, zero, extra] = output.trim().split(" ");
    if (!isOid(patchId) || !/^0{40}$|^0{64}$/.test(zero) || extra !== undefined) unavailable("malformed patch id");
    this.patches.set(key, patchId);
    return patchId;
  }

  scope(base: string, head: string): PrScope {
    if (!isOid(base) || !isOid(head)) unavailable("invalid approved HEAD or baseline");
    const fork = this.uniqueFork(head, [base]);
    const from = this.tree(fork), to = this.tree(head);
    if (from === to) drift("Approved PR has no tree changes");
    const commits = this.range(fork, head).map(commit => {
      if (!commit.parents.length || commit.parents.length > 2) unavailable("unsupported PR history");
      const patch_id = commit.parents.length === 1 ? this.patchId(commit) : undefined;
      return patch_id ? { ...commit, patch_id } : commit;
    });
    return { fork, head, tree_diff_sha256: createHash("sha256").update(this.diff(from, to)).digest("hex"), commits };
  }

  private mergeResult(result: ReturnType<typeof git>) {
    if (result.code === 1) return null;
    return oidOutput(result, "three-way merge result");
  }

  cleanMerge(commit: Commit) {
    if (commit.parents.length !== 2 ||
        this.mergeResult(this.invoke(["merge-tree", "--write-tree", "--no-messages", ...commit.parents])) !== commit.tree)
      drift("Merge commit contains changes beyond a clean two-parent merge");
  }

  private syntheticCommit(tree: string, parent?: string) {
    const key = [tree, parent].join(":");
    const cached = this.temporaryCommits.get(key);
    if (cached) return cached;
    const oid = oidOutput(this.invoke(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Forge range proof"]),
      "temporary replay commit");
    this.temporaryCommits.set(key, oid);
    return oid;
  }

  private replayTrees(base: string, ours: string, theirs: string) {
    const command = ["merge-tree", "--write-tree", "--no-messages"];
    if (this.explicitMergeBase) {
      const result = this.invoke([...command, "--merge-base=" + base, ours, theirs]);
      if (result.code !== 129 || !/unknown option [`']merge-base/.test(result.stderr)) return this.mergeResult(result);
      this.explicitMergeBase = false;
    }
    // Git versions before --merge-base can use two temporary children
    // of a single synthetic base to run the same three-way merge.
    const parent = this.syntheticCommit(base);
    return this.mergeResult(this.invoke([...command, this.syntheticCommit(ours, parent), this.syntheticCommit(theirs, parent)]));
  }

  replay(base: string, ours: string, theirs: string): string | null {
    if (base === ours) return theirs;
    if (base === theirs || ours === theirs) return ours;
    const key = [base, ours, theirs].join(":");
    if (this.replays.has(key)) return this.replays.get(key)!;
    const tree = this.replayTrees(base, ours, theirs);
    this.replays.set(key, tree);
    return tree;
  }
}

export function collectPrScope(dir: string, base: string, head: string) {
  return withObjectReader(dir, Date.now() + 10_000, reader => reader.scope(base, head));
}

function assignOriginals(reader: ObjectReader, scopes: PrScope[], commits: Commit[]) {
  const originals = new Map(scopes.flatMap(scope => scope.commits.map(commit => [commit.oid, commit] as const)));
  const patches = new Map<string, ScopedCommit[]>();
  for (const commit of originals.values()) {
    if (commit.patch_id) patches.set(commit.patch_id, [...patches.get(commit.patch_id) ?? [], commit]);
  }
  const assigned = new Map<string, string>();
  const used = new Set(commits.filter(commit => originals.has(commit.oid)).map(commit => commit.oid));
  for (const commit of commits) {
    reader.checkBudget();
    if (commit.parents.length > 1) reader.cleanMerge(commit);
    if (originals.has(commit.oid)) {
      assigned.set(commit.oid, commit.oid);
      continue;
    }
    if (commit.parents.length > 1) continue;
    if (!commit.parents.length) drift("Commit is outside the approved PR ranges");
    const patch = reader.patchId(commit);
    const parent = reader.commit(commit.parents[0]);
    const matches = (patch ? patches.get(patch) ?? [] : []).filter(original =>
      reader.replay(reader.commit(original.parents[0]).tree, parent.tree, original.tree) === commit.tree);
    if (matches.length !== 1 || used.has(matches[0].oid))
      drift("Commit has no unique unused equivalent in the approved PR ranges");
    assigned.set(commit.oid, matches[0].oid);
    used.add(matches[0].oid);
  }
  if ([...originals.keys()].some(oid => !used.has(oid))) drift("Tag history is missing part of an approved PR");
  return assigned;
}

function inclusionGroups(reader: ObjectReader, scopes: PrScope[], commits: Commit[], assigned: Map<string, string>) {
  const byOid = new Map(commits.map(commit => [commit.oid, commit]));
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
    const group = [...pending].filter(scope => scope.commits.every(commit => reached.has(commit.oid)));
    if (group.length) groups.push(group);
    for (const scope of group) pending.delete(scope);
  }
  if (pending.size) drift("Delivery path did not incorporate every approved PR");
  return groups;
}

function expectedTree(reader: ObjectReader, base: string, groups: PrScope[][]) {
  let tree = reader.tree(base);
  const applied: string[] = [];
  for (const group of groups) {
    const remaining = new Set(group);
    // A tied inclusion step may represent stacked or independent PRs.
    // All reproducible orders must lead to one tree.
    const outcomes = new Set<string>(), visited = new Set<string>();
    function apply(ours: string, included: string[]) {
      reader.checkBudget();
      const key = [ours, ...[...remaining].map(scope => scope.head).sort()].join(":");
      if (visited.has(key)) return;
      visited.add(key);
      if (!remaining.size) {
        outcomes.add(ours);
        if (outcomes.size > 1) drift("Simultaneous approved PR changes have ambiguous delivery order");
        return;
      }
      for (const scope of [...remaining]) {
        // A descendant's approved delta can depend on an approved ancestor
        // incorporated in the same delivery step.
        if ([...remaining].some(other => other !== scope && other.head !== scope.head &&
          reader.ancestor(other.head, scope.head))) continue;
        const boundary = reader.uniqueFork(scope.head, [base, ...applied, ...included]);
        const replayed = reader.replay(reader.tree(boundary), ours, reader.tree(scope.head));
        if (replayed === null) continue;
        remaining.delete(scope);
        apply(replayed, [...included, scope.head]);
        remaining.add(scope);
      }
    }
    apply(tree, []);
    if (!outcomes.size) drift("Approved PR changes cannot be independently reconstructed");
    tree = [...outcomes][0];
    applied.push(...group.map(scope => scope.head));
  }
  return tree;
}

export function proveTagRange(dir: string, tag: string, base: string, scopes: PrScope[], deadline: number) {
  return withObjectReader(dir, deadline, reader => {
    const ref = "refs/tags/" + tag;
    const object = oidOutput(git(dir, ["show-ref", "--verify", "--hash", ref], deadline), "exact local tag ref");
    const target = reader.peelCommit(object);
    if (!isOid(base)) unavailable("invalid locked baseline");
    if (!reader.ancestor(base, target)) drift("Tag target does not descend from the locked main baseline");
    if (!scopes.length) unavailable("missing approved PR scopes");
    const actual = scopes.map(scope => reader.scope(base, scope.head));
    for (let i = 0; i < scopes.length; i++) {
      const locked = scopes[i];
      const current = actual[i];
      if (locked.fork !== current.fork || locked.tree_diff_sha256 !== current.tree_diff_sha256 ||
          locked.commits.length !== current.commits.length ||
          locked.commits.some((c, j) => c.oid !== current.commits[j].oid || c.tree !== current.commits[j].tree ||
            c.parents.join(" ") !== current.commits[j].parents.join(" ") || c.patch_id !== current.commits[j].patch_id))
        unavailable("locked PR scope does not match the local objects");
    }
    const commits = reader.range(base, target);
    const assigned = assignOriginals(reader, actual, commits);
    const groups = inclusionGroups(reader, actual, commits, assigned);
    if (expectedTree(reader, base, groups) !== reader.tree(target))
      drift("Tag target tree does not preserve the approved PR changes");
    if (oidOutput(git(dir, ["show-ref", "--verify", "--hash", ref], deadline), "exact local tag ref") !== object)
      drift("Local tag target changed during the proof");
  });
}
