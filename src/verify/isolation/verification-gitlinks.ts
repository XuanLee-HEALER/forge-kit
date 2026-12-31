import { lstatSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { localPath } from "../../workbench/instance";
import type { IsolatedTreeEntry } from "../../git/pinned-tree";
import { isOid, type GitRunResult } from "../../git/git";

type Git = (cwd: string, args: string[]) => GitRunResult;

function* treeGitlinks(checkout: string, revision: string, git: Git) {
  const tree = git(checkout, ["ls-tree", "-r", "-z", revision]);
  if (tree.code) throw new Error("Cannot enumerate gitlinks at " + revision);
  for (const entry of tree.stdout.split("\0")) {
    const link = /^160000 commit ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (link) yield { oid: link[1], path: link[2] };
  }
}

// Fetch only the requested commit and its tree from the supplied local object store.
function fetchLocalObjects(source: string, target: string, oid: string, git: Git) {
  return git(target, [
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-recurse-submodules",
    "--depth=1",
    "--no-write-fetch-head",
    "--",
    source,
    oid,
  ]);
}

/** Materialize the candidate (or a gitlink) without other refs, remotes or history. */
export function checkoutLocalRevision(source: string, target: string, oid: string, git: Git) {
  const format = oid.length === 64 ? ["--object-format=sha256"] : [];
  const init = git(target, ["init", "--quiet", "--template=", ...format]);
  if (init.code) throw new Error("Cannot initialize isolated checkout: " + init.stderr);
  const fetch = fetchLocalObjects(source, target, oid, git);
  if (fetch.code) throw new Error("Cannot fetch local objects for " + oid + ": " + fetch.stderr);
  const select = git(target, ["checkout", "--quiet", "--no-recurse-submodules", "--detach", oid]);
  if (select.code) throw new Error("Cannot check out local revision " + oid + ": " + select.stderr);
}

/** A declared verification base that cannot be materialized or resolved. */
export class IsolatedVerificationBaseError extends Error {}

/** Make the bound base snapshot available without changing the detached candidate. */
export function materializeVerificationBase(
  source: string,
  target: string,
  base: string,
  head: string,
  git: Git,
) {
  if (!isOid(base))
    throw new IsolatedVerificationBaseError("Invalid isolated verification base commit ID: " + base);
  if (base !== head) {
    const fetch = fetchLocalObjects(source, target, base, git);
    if (fetch.code)
      throw new IsolatedVerificationBaseError(
        "Cannot fetch isolated verification base " + base + ": " + fetch.stderr,
      );
  }
  const commit = git(target, ["rev-parse", "--verify", "--end-of-options", base + "^{commit}"]);
  if (commit.code || commit.stdout.trim() !== base)
    throw new IsolatedVerificationBaseError(
      "Cannot resolve isolated verification base commit " +
        base +
        ": " +
        (commit.stderr || "resolved commit does not match the declared base"),
    );
}

// The committed tree supplies paths and OIDs. A locally initialized worktree
// supplies objects, never its mutable files or the URL in .gitmodules.
export function materializeGitlinks(source: string, checkout: string, revision: string, git: Git) {
  for (const { oid, path } of treeGitlinks(checkout, revision, git)) {
    const from = localPath(source, path);
    const target = localPath(checkout, path);
    requireLocalGitlink(from, path, oid, git);
    checkoutLocalRevision(from, target, oid, git);
    materializeGitlinks(from, target, oid, git);
  }
}

/** Require the local object source used by isolated checkout and its static inspection. */
function requireLocalGitlink(from: string, path: string, oid: string, git: Git) {
  const top = git(from, ["rev-parse", "--show-toplevel"]);
  if (top.code || top.stdout.replace(/\n$/, "") !== realpathSync(from))
    throw new Error("Missing local gitlink checkout for " + path + " at " + oid);
}

/** Inspect all fixed tree entries and local gitlink sources without materializing a checkout. */
export function isolatedTreeModes(
  source: string,
  revision: string,
  git: Git,
): Map<string, IsolatedTreeEntry> {
  const modes = new Map<string, IsolatedTreeEntry>([
    [".", { mode: "040000" }],
    [".git", { mode: "metadata" }],
  ]);
  function visit(dir: string, head: string, prefix: string) {
    const tree = git(dir, ["ls-tree", "-rtz", head]);
    if (tree.code) throw new Error("Cannot inspect isolated tree at " + head);
    for (const row of tree.stdout.split("\0")) {
      if (!row) continue;
      const tab = row.indexOf("\t");
      const [mode, , oid] = row.slice(0, tab).split(" ");
      const path = row.slice(tab + 1);
      const full = join(prefix, path);
      modes.set(full, { mode: mode === "160000" ? "040000" : mode, oid, source: dir });
      if (mode === "160000") {
        const from = localPath(dir, path);
        requireLocalGitlink(from, full, oid, git);
        const type = git(from, ["cat-file", "-t", oid]);
        if (type.code || type.stdout.trim() !== "commit")
          throw new Error("Missing local gitlink commit for " + full + " at " + oid);
        modes.set(join(full, ".git"), { mode: "metadata" });
        visit(from, oid, full);
      }
    }
  }
  visit(source, revision, "");
  return modes;
}

function gitlinkIdentity(dir: string, path: string, git: Git): string | null {
  if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return null;
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  const common = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const revision = git(dir, ["rev-parse", "--absolute-git-dir", "HEAD"]);
  const output = revision.stdout.replace(/\n$/, "");
  const separator = output.lastIndexOf("\n");
  const head = output.slice(separator + 1);
  if (
    top.code ||
    common.code ||
    revision.code ||
    separator < 1 ||
    !isOid(head) ||
    realpathSync(top.stdout.replace(/\n$/, "")) !== realpathSync(dir)
  )
    throw new Error("Cannot identify checkout of submodule: " + path);
  const gitDir = realpathSync(output.slice(0, separator));
  const commonDir = realpathSync(common.stdout.replace(/\n$/, ""));
  const repository = statSync(commonDir);
  return JSON.stringify([gitDir, commonDir, repository.dev, repository.ino, head]);
}

export type CheckoutGitlink = { path: string; identity: string | null };

export function snapshotCheckoutGitlinks(checkout: string, revision: string, git: Git): CheckoutGitlink[] {
  const snapshot: CheckoutGitlink[] = [];
  function visit(dir: string, head: string, prefix: string) {
    for (const { oid, path } of treeGitlinks(dir, head, git)) {
      const nested = localPath(dir, path);
      const fullPath = join(prefix, path);
      const identity = gitlinkIdentity(nested, fullPath, git);
      snapshot.push({ path: fullPath, identity });
      if (identity !== null) visit(nested, oid, fullPath);
    }
  }
  visit(checkout, revision, "");
  return snapshot;
}

// Git status can report a clean parent after a submodule checkout disappears.
export function recheckCheckoutGitlinks(checkout: string, snapshot: CheckoutGitlink[], git: Git) {
  for (const { path, identity } of snapshot) {
    if (gitlinkIdentity(localPath(checkout, path), path, git) !== identity)
      throw new Error("Verification changed the checkout submodule state: " + path);
  }
}
