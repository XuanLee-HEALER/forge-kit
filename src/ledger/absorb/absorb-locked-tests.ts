import { isOid, offlineGitInvocation, runProcess, withinProcessDeadline } from "../../git/git";
import { sha256Hex } from "../../shared/hash";
import { installedInstance } from "../../workflow/workflow-config";
import { pinnedTreeFiles } from "../../git/pinned-tree";
import { regularTestMode, type LockedTestBaseline } from "../spec/locked-test-updates";
import { effectiveTestBaseline } from "../spec/spec-state";
import type { EventRecord, LockedTreeEntry, TaskReadAccess, TaskRepoRecord } from "../base/types";
import type {
  ClosedEvidence,
  LockedTestUpdate,
  ReviewReference,
} from "../absorb-facts/absorb-evidence-bindings";
import { independentChildReviewGaps } from "../absorb-facts/absorb-review-graph";

type TreeObject = Pick<LockedTreeEntry, "mode" | "oid">;

/** Read local Git output without text conversion so binary lock tests retain their exact digest. */
function gitBytes(dir: string, args: string[]) {
  const { argv, env } = offlineGitInvocation(dir, args);
  let output: Uint8Array = new Uint8Array();
  const result = runProcess(argv, {
    env,
    maxBuffer: 32 * 1024 * 1024,
    onOutput: (bytes) => {
      output = bytes;
    },
  });
  if (result.code) throw new Error("Cannot read Git objects for frozen test absorption");
  return output;
}

/** Read exact net paths and final objects, representing both sides of renames independently. */
function changedObjects(dir: string, oldHead: string, newHead: string) {
  const output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    gitBytes(dir, [
      "diff-tree",
      "--raw",
      "-r",
      "-z",
      "--no-commit-id",
      "--no-renames",
      "--no-relative",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      "--no-abbrev",
      oldHead,
      newHead,
      "--",
    ]),
  );
  const result = new Map<string, TreeObject>();
  const rows = output.split("\0");
  if (rows.pop() !== "" || rows.length % 2)
    throw new Error("Incomplete Git changes for frozen test absorption");
  for (let i = 0; i < rows.length; i += 2) {
    const header = /^:[0-7]{6} ([0-7]{6}) [a-f0-9]+ ([a-f0-9]+) [ADMT]$/.exec(rows[i]);
    const path = rows[i + 1];
    if (!header || !isOid(header[2]) || !path || result.has(path))
      throw new Error("Invalid Git changes for frozen test absorption");
    result.set(path, { mode: header[1], oid: header[2] });
  }
  return result;
}

function sameObject(left: TreeObject | undefined, right: TreeObject | undefined) {
  return left?.mode === right?.mode && left?.oid === right?.oid;
}

function matchesIdentity(lock: LockedTestBaseline, path: string, entry: TreeObject) {
  return (
    regularTestMode(entry.mode) &&
    (lock.modes?.[path] === undefined || lock.modes[path] === entry.mode) &&
    (lock.blobs[path] === undefined || lock.blobs[path] === entry.oid) &&
    (lock.tracked[path] === undefined || lock.tracked[path] === entry.oid)
  );
}

/** Plan only Git-proven updates to existing parent locks, leaving unrelated locked files in place. */
export function planLockedTestUpdates(
  ledger: TaskReadAccess,
  parent: TaskRepoRecord,
  child: ClosedEvidence["closed_repos"][number],
  closeEvent: EventRecord,
  newHead: string,
  dir: string,
  sources: ReviewReference[],
): LockedTestUpdate[] | undefined {
  const parentLock = effectiveTestBaseline(ledger, parent.task_id);
  if (!parentLock || parentLock.amended) return;
  const prefix = parent.repo + "/";
  const paths = [...new Set([...Object.keys(parentLock.files ?? {}), ...Object.keys(parentLock.blobs)])]
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
  if (!paths.length) return;

  const fail = (reason: string): never => {
    throw new Error("Frozen test drift in " + parent.repo + ": " + reason);
  };
  return withinProcessDeadline(Date.now() + 10_000, () => {
    const oldHead = parent.head_sha!;
    const childBase = child.base_sha!;
    const childHead = child.head_sha!;
    const oldTree = pinnedTreeFiles(dir, oldHead, paths);
    const newTree = oldHead === newHead ? oldTree : pinnedTreeFiles(dir, newHead, paths);
    const childChanges = changedObjects(dir, childBase, childHead);
    const intersection = paths.filter((path) => childChanges.has(path));
    const changed = new Set(intersection);
    for (const path of paths) {
      const key = prefix + path;
      const old = oldTree.get(path);
      if (old ? !matchesIdentity(parentLock, key, old) : Object.hasOwn(parentLock.tracked, key))
        fail(key + " differs before absorption");
      // A legacy test lock without an OID must still match the original content at the old HEAD.
      if (
        old &&
        parentLock.blobs[key] === undefined &&
        parentLock.tracked[key] === undefined &&
        sha256Hex(gitBytes(dir, ["cat-file", "blob", old.oid])) !== parentLock.files?.[key]
      )
        fail(key + " differs before absorption");
      if (!changed.has(path) && !sameObject(old, newTree.get(path)))
        fail(key + " changed outside the child delta");
    }
    if (!intersection.length) return;

    const close = JSON.parse(closeEvent.payload_json) as ClosedEvidence & { force_incomplete?: boolean };
    const childLock = effectiveTestBaseline(ledger, child.task_id, closeEvent.seq);
    if (
      close.force_incomplete ||
      !childLock?.files ||
      childLock.amended ||
      close.freeze_seq !== childLock.freezeSeq
    )
      return fail("the child has no closed frozen lock baseline");

    const updates: LockedTestUpdate[] = [];
    for (const path of intersection) {
      const key = prefix + path;
      const old = oldTree.get(path);
      const next = newTree.get(path);
      const old_sha256 = parentLock.files?.[key];
      const new_sha256 = childLock.files[key];
      if (
        !old ||
        !next ||
        !old_sha256 ||
        !new_sha256 ||
        next.mode !== old.mode ||
        !sameObject(next, childChanges.get(path)) ||
        !matchesIdentity(childLock, key, next) ||
        sha256Hex(gitBytes(dir, ["cat-file", "blob", next.oid])) !== new_sha256
      )
        return fail(key + " lacks a compatible child lock for the merged file");
      if (next.oid === old.oid) continue;
      if (sha256Hex(gitBytes(dir, ["cat-file", "blob", old.oid])) !== old_sha256)
        return fail(key + " differs before absorption");
      updates.push({
        path: key,
        old_sha256,
        new_sha256,
        old_blob: old.oid,
        new_blob: next.oid,
        mode: old.mode,
      });
    }
    // A parent that already carries the locked child result does not replace its baseline here.
    if (!updates.length) return;

    for (const [path, entry] of changedObjects(dir, oldHead, newHead)) {
      if (!sameObject(entry, childChanges.get(path)))
        fail("the parent range contains a change outside the child result at " + path);
    }
    const gaps = independentChildReviewGaps(
      dir,
      {
        repo: child.repo,
        depth: close.verification_depth,
        settings: installedInstance(ledger.workbenchRoot)?.review?.value,
      },
      childBase,
      childHead,
      new Set(childChanges.keys()),
      sources,
    );
    if (gaps.length) fail("child review coverage missing for " + gaps.join(", "));
    return updates;
  });
}
