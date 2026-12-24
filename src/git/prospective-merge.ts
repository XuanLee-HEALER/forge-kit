import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isOid, runGit, runProcess, checkoutEnvironment } from "./git";

export function git(dir: string, args: string[], env?: Record<string, string | undefined>) {
  const r = env ? runProcess(["git", "-C", dir, ...args], { env }) : runGit(dir, args);
  if (r.code) throw new Error("git " + args[0] + " failed: " + r.stderr);
  return r.stdout;
}
// Simulate the merge in a temporary object store, preserving the caller's refs, index and objects.
export function prospectiveMergeTree(dir: string, target: string, head: string) {
  if (!runGit(dir, ["merge-base", "--is-ancestor", target, head]).code) {
    return git(dir, ["rev-parse", head + "^{tree}"]).trim();
  }
  const original = git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).trim();
  const objects = mkdtempSync(join(tmpdir(), "forge-ship-objects-"));
  try {
    const env = {
      ...checkoutEnvironment(),
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: original,
    };
    const result = git(dir, ["merge-tree", "--write-tree", target, head], env).trim();
    if (!isOid(result)) throw new Error("Cannot verify prospective merge tree");
    return result;
  } finally {
    rmSync(objects, { recursive: true, force: true });
  }
}
