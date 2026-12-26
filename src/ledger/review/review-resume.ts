import { canonicalRepoPath, reviewRoles } from "../../workbench/config";
import { lifecycleSession } from "../base/session";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import type { LedgerReader } from "../base/types";
import { getSpecState } from "../spec/spec-state";
import { convergenceContributions, l3Contributions } from "./convergence";

interface ResumeOptions {
  repo?: string;
  branch?: string;
  role?: string;
  reason?: string;
}

/** Append a scoped breaker reset only when the selected group has effective blocked receipts. */
export function resumeReview(ledger: LedgerReader, task: string, options: ResumeOptions) {
  return withImmediateTx(ledger.db, () => {
    if (ledger.getTask(task)?.status !== "OPEN") throw new Error("Review recovery requires an OPEN task");
    const reason = options.reason?.trim();
    if (!reason) throw new Error("Review recovery requires a nonempty --reason");
    const role = options.role ?? null;
    if (role !== null && !reviewRoles.some((candidate) => candidate === role)) {
      throw new Error("Unknown --role");
    }
    if (options.repo !== undefined && !options.repo.trim()) throw new Error("Empty --repo");
    if (options.branch !== undefined && !options.branch.trim()) throw new Error("Empty --branch");
    const repo =
      options.repo === undefined ? undefined : canonicalRepoPath(ledger.workbenchRoot, options.repo);
    const rows = ledger
      .getTaskRepos(task)
      .filter(
        (row) =>
          (repo === undefined || row.repo === repo) && (!options.branch || row.branch === options.branch),
      );
    if (rows.length !== 1)
      throw new Error("Select one attached repository and branch with --repo and --branch");
    const attachment = rows[0];
    const spec = getSpecState(ledger, task, { metadataOnly: true });
    const seq = ledger.db
      .query<{ seq: number }, [string]>("SELECT MAX(seq) AS seq FROM events WHERE task_id=?")
      .get(task)!.seq;
    const target = { task_id: task, repo: attachment.repo, branch: attachment.branch, seq: seq + 1 };
    const convergence = convergenceContributions(ledger, target);
    const l3 = l3Contributions(ledger, target, spec);
    const roles = role === null ? reviewRoles : [role];
    let previous = 0;
    let latest = 0;
    let l3Total = 0;
    for (const candidate of roles) {
      const convergenceSeqs = convergence.get(candidate) ?? [];
      const l3Seqs = l3.get(candidate) ?? [];
      previous = Math.max(previous, convergenceSeqs.length);
      l3Total += l3Seqs.length;
      latest = Math.max(latest, convergenceSeqs[0] ?? 0, l3Seqs[0] ?? 0);
    }
    previous = Math.max(previous, l3Total);
    if (previous === 0)
      throw new Error("No effective blocked review records to resume for the selected target");

    return appendEventInTx(ledger.db, {
      task_id: task,
      event_type: "REVIEW_BREAKER_RESUMED",
      actor: "agent",
      session_id: lifecycleSession(),
      repo: attachment.repo,
      branch: attachment.branch,
      payload: {
        repo: attachment.repo,
        branch: attachment.branch,
        role,
        reason,
        resumed_after_seq: latest,
        previous_consecutive_blocked: previous,
      },
    });
  });
}
