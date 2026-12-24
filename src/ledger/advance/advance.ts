import { readGitBranchHead, resolveGitCommit } from "../../git/range-changes";
import { canonicalRepoPath } from "../../workbench/config";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { readinessContext } from "../readiness/readiness-context";
import { lifecycleSession } from "../base/session";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import type { TaskQueryReader } from "../base/read-queries";
import {
  advancementEventType,
  advancementProof,
  errorMessage,
  positiveSequence,
  projectAdvancement,
} from "../readiness/advancement-proof";

interface AdvanceOptions {
  repo?: string;
  branch?: string;
  from: string;
  to?: string;
  kind: string[];
  reason: string;
  checkSeq?: string;
}

/** Append a complete batch against one locked task snapshot and one pinned branch tip. */
export function advanceEvidence(ledger: TaskQueryReader, taskId: string, options: AdvanceOptions) {
  const reason = options.reason.trim();
  if (!reason) throw new Error("Advancement requires a nonempty --reason");
  const kinds = [...new Set(options.kind)];
  if (!kinds.length) throw new Error("Advancement requires at least one --kind");
  const expected = options.checkSeq === undefined ? undefined : Number(options.checkSeq);
  if (
    options.checkSeq !== undefined &&
    (!/^[1-9][0-9]*$/.test(options.checkSeq) || !positiveSequence(expected))
  )
    throw new Error("--check-seq must be a positive safe integer");
  if (options.repo === "" || options.branch === "")
    throw new Error("Select one attached --repo and --branch");
  const selected =
    options.repo === undefined ? undefined : canonicalRepoPath(ledger.workbenchRoot, options.repo);
  return withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(taskId);
    if (!task) throw new Error("Task not found: " + taskId);
    if (task.status !== "OPEN") throw new Error("Evidence advancement requires an OPEN task");
    const matching = ledger
      .getTaskRepos(taskId)
      .filter(
        (row) =>
          (selected === undefined || row.repo === selected) &&
          (options.branch === undefined || row.branch === options.branch),
      );
    if (matching.length !== 1)
      throw new Error("Select one attached repository and branch with --repo and --branch");
    const [attachment] = matching;
    const { repo, branch } = attachment;
    const events = ledger.getTaskEvents(taskId);
    const through = events.at(-1)?.seq ?? 0;
    if (expected !== undefined && expected !== through)
      throw new Error(`Stale check_seq #${expected}; task is at #${through}. Recheck the task and retry`);

    const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
    const live = readGitBranchHead(dir, branch);
    const from = resolveGitCommit(dir, options.from);
    const head = options.to === undefined ? live : resolveGitCommit(dir, options.to);
    const ctx = readinessContext(
      ledger,
      { task_id: taskId, repo, branch, head_sha: head, checkoutDir: dir },
      task,
      false,
    );
    const proof = advancementProof(ctx, attachment, dir, live, events);
    const batch = kinds.map((kind, index) => {
      try {
        return proof.candidate(kind, from, head, reason, through, index).payload;
      } catch (error) {
        throw new Error(`Cannot advance ${kind} from ${from} to ${head}: ${errorMessage(error)}`);
      }
    });
    if (readGitBranchHead(dir, branch) !== live)
      throw new Error("Attached branch HEAD changed during advancement; recheck the task and retry");

    const session = lifecycleSession();
    return batch.map((payload) =>
      projectAdvancement(
        appendEventInTx(ledger.db, {
          task_id: taskId,
          repo,
          branch,
          sha: head,
          event_type: advancementEventType,
          actor: "agent",
          session_id: session,
          payload: { ...payload },
        }),
        true,
      ),
    );
  });
}
