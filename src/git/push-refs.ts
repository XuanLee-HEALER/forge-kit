import { incompleteRead, lstatSync } from "../shared/read-observer";
import { resolve } from "node:path";
import { type GitRunResult, isOid, offlineGitInvocation, runProcess } from "./git";

/** Inspect local Git state without object replacement or lazy network fetches. */
export function inspectPushGit(
  dir: string,
  args: string[],
  expectedDiagnostic?: (result: GitRunResult) => boolean,
) {
  const { argv, env } = offlineGitInvocation(dir, args);
  return runProcess(argv, { env, expectedDiagnostic });
}

/** Check the format of a full Git ref without consulting a remote. */
export function isFullPushRef(dir: string, ref: unknown): ref is string {
  return (
    typeof ref === "string" &&
    ref.startsWith("refs/") &&
    !ref.includes("\0") &&
    inspectPushGit(dir, ["check-ref-format", ref]).code === 0
  );
}

/** Distinguish an absent ref from an unreadable ref that quiet verification could not resolve. */
function pushRefIsAbsent(dir: string, ref: string): boolean {
  const unsupported = "error: unknown option `exists'";
  const lookup = inspectPushGit(dir, ["show-ref", "--exists", ref], ({ code, stdout, stderr }) => {
    if (stdout) return false;
    if (code === 2) return stderr === "error: reference does not exist\n";
    return code === 129 && stderr.startsWith(unsupported + "\nusage: git show-ref");
  });
  if (lookup.termination) return false;
  if (lookup.code === 2) {
    if (lookup.stdout) incompleteRead();
    return true;
  }
  if (lookup.code !== 129 || !lookup.stderr.startsWith(unsupported)) return false;

  // Older Git uses file-based refs. A failed verified lookup may still have a broken loose ref.
  const location = inspectPushGit(dir, ["rev-parse", "--git-path", ref]);
  const path = location.stdout.replace(/\n$/, "");
  if (location.code || location.termination || !path) return false;
  try {
    const entry = lstatSync(resolve(dir, path), { throwIfNoEntry: false });
    return !entry || entry.isDirectory();
  } catch (error) {
    incompleteRead();
    throw error;
  }
}

/** Read the exact attachment ref. Only a definite absence permits a recorded-head fallback. */
export function pushBranchHead(dir: string, branch: string): string | null {
  const ref = "refs/heads/" + branch;
  if (!isFullPushRef(dir, ref)) throw new Error("Invalid attached Git branch: " + branch);
  const exists = inspectPushGit(dir, ["show-ref", "--verify", "--quiet", ref]);
  if (
    exists.code === 1 &&
    !exists.stderr &&
    !exists.stdout &&
    !exists.termination &&
    pushRefIsAbsent(dir, ref)
  )
    return null;
  if (exists.code || exists.termination) {
    incompleteRead();
    throw new Error("Cannot inspect attached Git ref " + ref);
  }
  const result = inspectPushGit(dir, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
  const head = result.stdout.trim();
  if (result.code || result.termination || !isOid(head)) {
    incompleteRead();
    throw new Error("Cannot resolve commit " + ref);
  }
  return head;
}

/** Verify that a full object ID denotes a locally available commit. */
export function hasLocalPushCommit(dir: string, head: string): boolean {
  if (!isOid(head)) return false;
  const result = inspectPushGit(dir, ["cat-file", "-t", head]);
  return !result.code && !result.termination && result.stdout.trim() === "commit";
}
