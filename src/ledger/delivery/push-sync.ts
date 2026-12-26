import { lifecycleSession } from "../base/session";
import { realpathSync } from "../../shared/read-observer";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import type { TaskRepoRecord } from "../base/types";
import { isOid, runGit } from "../../git/git";
import { attached } from "./delivery-tools";
import { requireChildDelivery } from "../child-policy/child-delivery";
import { hasLocalPushCommit, inspectPushGit, isFullPushRef, pushBranchHead } from "../../git/push-refs";
import type { LedgerReader, EventRecord } from "../base/types";
import type { RecordEvidenceParams } from "../evidence/evidence";

import { withImmediateTx } from "../base/transactions";

type PushEvidenceLedger = LedgerReader & { recordEvidence(params: RecordEvidenceParams): EventRecord };

/** Capture the effective read URL privately for the transaction's origin drift check. */
function originReadUrl(dir: string): string {
  const result = runGit(dir, ["remote", "get-url", "origin"]);
  if (result.code || result.termination || !result.stdout.trim())
    throw new Error("Cannot determine the read address for origin");
  return result.stdout;
}

/** Return the unique exact advertised ref, or null if origin does not advertise it. */
function remoteOid(dir: string, ref: string): string | null {
  const result = runGit(dir, ["ls-remote", "--exit-code", "--refs", "origin", ref]);
  if (result.code === 2 && !result.termination && !result.stdout) return null;
  if (result.code || result.termination) throw new Error("Cannot query origin ref " + ref);
  let oid = null;
  const seen = new Set<string>();
  for (const line of result.stdout.replace(/\n$/, "").split("\n")) {
    const [value, name, extra] = line.split("\t");
    if (extra !== undefined || !isOid(value) || !isFullPushRef(dir, name) || seen.has(name))
      throw new Error("Invalid or duplicate response for origin ref " + ref);
    seen.add(name);
    if (name === ref) oid = value;
  }
  return oid;
}

/** Resolve origin's advertised default branch, using main when HEAD has no usable branch target. */
function defaultRef(dir: string): string {
  const result = runGit(dir, ["ls-remote", "--symref", "origin", "HEAD"]);
  if (result.code || result.termination) throw new Error("Cannot query the default branch of origin");
  let target: string | undefined;
  let head = false;
  for (const line of result.stdout.replace(/\n$/, "").split("\n").filter(Boolean)) {
    const [value, name, extra] = line.split("\t");
    if (extra !== undefined) throw new Error("Invalid response for origin HEAD");
    if (name !== "HEAD" && isOid(value) && isFullPushRef(dir, name)) continue;
    if (name === "HEAD" && value.startsWith("ref: ") && target === undefined) {
      target = value.slice("ref: ".length);
      if (isFullPushRef(dir, target)) continue;
    }
    if (name === "HEAD" && isOid(value) && !head) {
      head = true;
      continue;
    }
    throw new Error("Invalid or duplicate response for origin HEAD");
  }
  return target?.startsWith("refs/heads/") ? target : "refs/heads/main";
}

/** Prove containment from the exact remote observation and local commit graph only. */
function verifyRemoteHead(dir: string, branch: string, head: string, requestedRef?: string) {
  let ref = requestedRef ?? "refs/heads/" + branch;
  if (!ref.startsWith("refs/")) ref = "refs/heads/" + ref;
  if (!isFullPushRef(dir, ref)) throw new Error("Invalid remote ref");
  let tip = remoteOid(dir, ref);
  const defaultTarget = !tip && requestedRef === undefined;
  if (defaultTarget) {
    ref = defaultRef(dir);
    tip = remoteOid(dir, ref);
  }
  if (!tip) throw new Error("Origin ref does not exist: " + ref);
  if (tip !== head) {
    if (!hasLocalPushCommit(dir, head)) throw new Error("Cannot resolve local attached commit " + head);
    const peeled = inspectPushGit(dir, ["rev-parse", "--verify", "--end-of-options", tip + "^{commit}"]);
    const remoteCommit = peeled.stdout.trim();
    if (peeled.code || peeled.termination || !isOid(remoteCommit))
      throw new Error("Origin tip " + tip + " for " + ref + " is not a locally available commit object");
    const result = inspectPushGit(dir, ["merge-base", "--is-ancestor", head, remoteCommit]);
    if (result.termination || (result.code && (result.code !== 1 || result.stderr)))
      throw new Error("Git cannot prove whether origin ref " + ref + " contains " + head);
    if (result.code === 1) throw new Error("Origin ref " + ref + " does not contain attached commit " + head);
  }
  return { ref, tip, defaultTarget };
}

/** Record a tool receipt only after verifying origin and rechecking the attachment under a write transaction. */
export function syncPush(
  ledger: PushEvidenceLedger,
  task: string,
  repo: string,
  ref?: string,
  branch?: string,
) {
  const attachment = attached(ledger, task, repo, branch);
  const candidate = pushCandidate(ledger.workbenchRoot, attachment);
  const { dir, head, branchExists } = candidate;
  const origin = originReadUrl(dir);
  const remote = verifyRemoteHead(dir, attachment.branch, head, ref);
  return withImmediateTx(ledger.db, () => {
    requireChildDelivery(ledger, [task], {
      endpoint: ledger.getTask(task)?.endpoint === "push" ? "push" : undefined,
      branches: [{ repo: attachment.repo, branch: remote.ref, dir, defaultTarget: remote.defaultTarget }],
    });
    const live = attached(ledger, task, repo, branch);
    if (
      live.repo !== attachment.repo ||
      live.branch !== attachment.branch ||
      live.attached_at !== attachment.attached_at ||
      live.base_sha !== attachment.base_sha ||
      live.worktree !== attachment.worktree
    )
      throw new Error("Attachment changed while verifying push");
    const current = pushCandidate(ledger.workbenchRoot, live);
    if (current.dir !== dir || current.head !== head || current.branchExists !== branchExists)
      throw new Error("Attached checkout or branch changed while verifying push");
    if (originReadUrl(dir) !== origin) throw new Error("Origin read address changed while verifying push");
    ledger.db
      .query(
        "UPDATE task_repos SET head_sha = ? WHERE task_id = ? AND canonical_repo(repo) = canonical_repo(?) AND branch = ?",
      )
      .run(head, task, attachment.repo, attachment.branch);
    return ledger.recordEvidence({
      task_id: task,
      repo: attachment.repo,
      branch: attachment.branch,
      sha: head,
      kind: "push",
      source: "tool",
      actor: "tool",
      session_id: lifecycleSession(),
      status: "pass",
      summary: "Verified push to origin " + remote.ref,
      meta: {
        remote: "origin",
        remote_ref: remote.ref,
        remote_oid: remote.tip,
        pushed_head: head,
      },
    });
  });
}

/** Read the sync candidate from the verified checkout and capture whether its branch still exists. */
function pushCandidate(root: string, row: TaskRepoRecord) {
  const dir = realpathSync(resolveTaskCheckout(root, row).dir);
  const live = pushBranchHead(dir, row.branch);
  const head = live ?? row.head_sha;
  if (!head || !isOid(head)) throw new Error("No recorded commit for missing attached branch " + row.branch);
  return { dir, head, branchExists: live !== null };
}
