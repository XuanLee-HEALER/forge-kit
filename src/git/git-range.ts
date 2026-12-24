import { isOid, runGit } from "./git";
import { checkoutOriginUrls, originUrlsHash } from "./git-pin";
import { parseGitRemoteRepo } from "../command-analysis/gh-remote";
import type { PrScope } from "./pr-scope";
import { drift, unavailable, withObjectReader, readTagObject } from "./range-objects";
import { assignOriginals, inclusionGroups, expectedTree } from "./range-replay";

export { RangeError } from "./range-objects";
export type { PrScope } from "./pr-scope";

/** Require fetch and push URLs to identify one repository before pinning their digest. */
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

/** Read exactly one live main ref and reject ambiguous or malformed remote output. */
export function observeRangeBase(dir: string) {
  const result = runGit(dir, ["ls-remote", "--exit-code", "--refs", "origin", "refs/heads/main"]);
  const [oid, ref] = result.stdout.replace(/\n$/, "").split("\t");
  if (result.code || !isOid(oid) || ref !== "refs/heads/main" || result.stdout !== oid + "\t" + ref + "\n")
    throw new Error("Cannot lock the live origin/main baseline");
  return oid;
}

/** Snapshot the approved range and patch IDs using a bounded, temporary object database. */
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

/** Rebuild the approved tree within the deadline and recheck the tag before accepting it. */
export function proveTagRange(dir: string, tag: string, base: string, scopes: PrScope[], deadline: number) {
  return withObjectReader(dir, deadline, (reader) => {
    const ref = "refs/tags/" + tag;
    const object = readTagObject(dir, ref, deadline);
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
    if (readTagObject(dir, ref, deadline) !== object) drift("Local tag target changed during the proof");
  });
}
