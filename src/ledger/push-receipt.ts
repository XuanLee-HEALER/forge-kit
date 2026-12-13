import { incompleteRead, lstatSync, realpathSync } from "../shared/read-observer";
import { resolve } from "node:path";
import { type GitRunResult, isOid, offlineGitInvocation, runProcess } from "../git/git";
import { resolveTaskCheckout } from "./checkout";
import type { TaskReader } from "./queries";
import type { TaskRepoRecord } from "./types";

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

type PushEvent = { actor: string; repo: string | null; branch: string | null; sha: string | null };
type PushPayload = {
  source?: unknown;
  kind?: unknown;
  status?: unknown;
  meta?: { remote?: unknown; remote_ref?: unknown; remote_oid?: unknown; pushed_head?: unknown };
};

/** Classify tool push evidence by its explicit provenance, independent of Git and receipt validity. */
export function isToolPushEvidence(payload: Pick<PushPayload, "kind" | "source">, actor: string): boolean {
  return actor === "tool" && payload?.source === "tool" && payload.kind === "push";
}

/** Recognize a push-sync receipt only for the exact repository, branch and revision it attests. */
export function matchesPushReceipt(
  dir: string,
  event: PushEvent,
  payload: PushPayload,
  repo: string,
  branch: string,
  head: string,
): boolean {
  const meta = payload?.meta;
  return (
    isToolPushEvidence(payload, event.actor) &&
    event.repo === repo &&
    event.branch === branch &&
    event.sha === head &&
    payload.status === "pass" &&
    meta?.remote === "origin" &&
    meta.pushed_head === head &&
    isOid(head) &&
    typeof meta.remote_oid === "string" &&
    isOid(meta.remote_oid) &&
    isFullPushRef(dir, meta.remote_ref)
  );
}

/** Read only tool receipts bound to the candidate attachment and commit. */
export function hasPushReceipt(ledger: TaskReader, row: TaskRepoRecord, head: string, dir: string): boolean {
  const events = ledger.db
    .query<PushEvent & { payload_json: string }, [string, string, string, string]>(
      `SELECT actor, repo, branch, sha, payload_json FROM events
       WHERE task_id = ? AND repo = ? AND branch = ? AND sha = ?
         AND event_type = 'EVIDENCE_CAPTURED' AND actor = 'tool'`,
    )
    .all(row.task_id, row.repo, row.branch, head);
  return events.some((event) => {
    try {
      return matchesPushReceipt(dir, event, JSON.parse(event.payload_json), row.repo, row.branch, head);
    } catch {
      return false;
    }
  });
}

/** Read the sync candidate from the verified checkout and capture whether its branch still exists. */
export function pushCandidate(root: string, row: TaskRepoRecord) {
  const dir = realpathSync(resolveTaskCheckout(root, row).dir);
  const live = pushBranchHead(dir, row.branch);
  const head = live ?? row.head_sha;
  if (!head || !isOid(head)) throw new Error("No recorded commit for missing attached branch " + row.branch);
  return { dir, head, branchExists: live !== null };
}
