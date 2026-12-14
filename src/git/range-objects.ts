import { sha256Hex } from "../shared/hash";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isPathWithin } from "../shared/fs-safe";
import { checkoutEnvironment, isOid, offlineGitInvocation, runProcess, withinProcessDeadline } from "./git";
import type { Commit, PrScope } from "./pr-scope";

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
  /** Classify a proof failure so callers can distinguish budget, object availability and range drift. */
  constructor(
    readonly kind: Failure,
    message: string,
  ) {
    super(message);
  }
}

/** Report missing or unsupported object evidence separately from a proved range mismatch. */
export function unavailable(operation: string): never {
  throw new RangeError("objects", "Git evidence unavailable: " + operation);
}

/** Reject a reconstructed history or tree that disagrees with the approved ranges. */
export function drift(reason: string): never {
  throw new RangeError("range", reason);
}

/** Honor the shared wall-clock deadline across all proof operations. */
function checkBudget(deadline: number) {
  if (Date.now() >= deadline) throw new RangeError("budget", "Git range proof timed out");
}

/** Run offline Git with bounded output and the remaining proof time. */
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

/** Translate unsuccessful Git operations into an evidence error for the named operation. */
function checked(result: ReturnType<typeof git>, operation: string) {
  if (result.code) unavailable(operation);
  return result;
}

/** Accept exactly a Git object ID from a successful command. */
function oidOutput(result: ReturnType<typeof git>, operation: string) {
  const oid = checked(result, operation).stdout.replace(/\n$/, "");
  if (!isOid(oid)) unavailable(operation);
  return oid;
}

/** Read original objects through an alternate, leaving temporary merge objects outside the checkout. */
export function withObjectReader<T>(
  dir: string,
  deadline: number,
  operation: (reader: ObjectReader) => T,
): T {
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
    if ([worktree, dirname(objects)].some((path) => isPathWithin(path, temporaryRoot)))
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

export class ObjectReader {
  private commits = new Map<string, Commit>();
  private trees = new Map<string, string>();
  private checkedTrees = new Set<string>();
  private paths = new Map<string, string[]>();
  private mergeDifferences = new Map<string, string[]>();
  private replays = new Map<string, string | null>();
  private temporaryCommits = new Map<string, string>();
  private explicitMergeBase = true;

  /** Bind all object reads and cached proof data to one directory and a shared absolute deadline. */
  constructor(
    private dir: string,
    private deadline: number,
  ) {}

  /** Throw a budget error once the proof deadline is reached, including during search between Git calls. */
  checkBudget() {
    checkBudget(this.deadline);
  }

  private invoke(args: string[], stdin?: Uint8Array) {
    return git(this.dir, args, this.deadline, stdin);
  }

  /** Dereference annotated or lightweight tags to one commit. */
  peelCommit(oid: string) {
    return oidOutput(this.invoke(["rev-parse", "--verify", oid + "^{commit}"]), "local tag target");
  }

  /** Resolve and verify a tree object before caching it for later replays. */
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

  /** Only serve commit objects already checked by the batched reader. */
  commit(oid: string): Commit {
    const commit = this.commits.get(oid);
    if (!commit) unavailable("commit object was not loaded");
    return commit;
  }

  /** Validate batch framing and object IDs before trusting parent and tree headers. */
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
      const parents: string[] = [];
      for (const line of headers) if (line.startsWith("parent ")) parents.push(line.slice(7));
      if (!headers[0].startsWith("tree ") || !isOid(tree) || parents.some((parent) => !isOid(parent)))
        unavailable("malformed commit object");
      this.commits.set(oid, { oid, tree, parents });
      offset = end + 1;
    }
    if (offset !== bytes.length) unavailable("unexpected trailing commit objects");
    this.requireTrees(missing.map((oid) => this.commit(oid).tree));
  }

  /** Check every uncached object is a tree in the requested order. */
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

  /** Reject missing or multiple merge bases to keep reconstruction deterministic. */
  uniqueFork(head: string, others: string[]) {
    return oidOutput(
      this.invoke(["merge-base", "--all", head, ...others]),
      "missing or non-unique merge base",
    );
  }

  /** Distinguish unrelated commits from a failed ancestry query. */
  ancestor(ancestor: string, target: string) {
    const result = this.invoke(["merge-base", "--is-ancestor", ancestor, target]);
    if (result.code > 1) unavailable("ancestry");
    return result.code === 0;
  }

  /** Load a bounded topological range in parent-before-child order. */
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

  /** Use stable binary patch options independent of checkout configuration. */
  private diff(from: string, to: string) {
    return checked(
      this.invoke(["diff-tree", ...stableDiffOptions, "--no-commit-id", from, to, "--"]),
      "stable tree diff",
    ).bytes;
  }

  /** Compute stable patch IDs for nonempty single-parent changes and require a complete response. */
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

  /** Decode NUL-delimited paths strictly so invalid names cannot hide an overlap. */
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

  /** Capture the fork, ordered commits and exact tree-diff digest for a nonempty approval. */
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
      tree_diff_sha256: sha256Hex(this.diff(from, to)),
      commits,
    };
  }

  /** Return null for a merge conflict and reject an unusable result object. */
  private mergeResult(result: ReturnType<typeof git>) {
    if (result.code === 1) return null;
    return oidOutput(result, "three-way merge result");
  }

  /** Accept a merge commit only when its tree matches the clean merge of both parents. */
  cleanMerge(commit: Commit) {
    if (
      commit.parents.length !== 2 ||
      this.mergeResult(this.invoke(["merge-tree", "--write-tree", "--no-messages", ...commit.parents])) !==
        commit.tree
    )
      drift("Merge commit contains changes beyond a clean two-parent merge");
  }

  /** Identify paths edited beyond an automatic merge, including paths reported as conflicted. */
  mergeDifference(commit: Commit): string[] {
    const cached = this.mergeDifferences.get(commit.oid);
    if (cached) return cached;
    if (commit.parents.length !== 2) unavailable("expected a two-parent merge");
    const result = this.invoke([
      "merge-tree",
      "--write-tree",
      "--no-messages",
      "--name-only",
      "-z",
      ...commit.parents,
    ]);
    if (result.code !== 0 && result.code !== 1) unavailable("three-way merge result");
    let fields: string[];
    try {
      fields = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes).split("\0");
    } catch {
      return unavailable("undecodable merge paths");
    }
    const [tree, ...conflicts] = fields;
    if (!isOid(tree) || fields.at(-1) !== "" || (result.code === 0 && conflicts.some(Boolean)))
      unavailable("malformed merge result");
    this.requireTrees([tree]);
    const paths = [...new Set([...conflicts.filter(Boolean), ...this.changedPaths(tree, commit.tree)])];
    this.mergeDifferences.set(commit.oid, paths);
    return paths;
  }

  /** Cache synthetic history for merge-tree on Git versions without explicit merge-base support. */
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

  /** Try the explicit base first, falling back to a synthetic history where required. */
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

  /** Cache both clean replay results and conflicts within this proof. */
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

/** Resolve only the exact tag ref so a branch or abbreviated name cannot satisfy a tag proof. */
export function readTagObject(dir: string, ref: string, deadline: number) {
  return oidOutput(git(dir, ["show-ref", "--verify", "--hash", ref], deadline), "exact local tag ref");
}
