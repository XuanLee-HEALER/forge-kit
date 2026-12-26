import type { TaskReadAccess, TaskRepoRecord } from "../base/types";
import { ReviewGitError } from "../review-facts/review-range";
import { projectPhase } from "./phase-projection";

/** Resolve the same effective prefix and invalidation floor for planning and readiness. */
export function phaseReviewWindow(ledger: TaskReadAccess, attachment: TaskRepoRecord) {
  const projection = projectPhase(ledger, attachment.task_id);
  const target = projection?.targets.find(
    (row) => row.repo === attachment.repo && row.branch === attachment.branch,
  );
  if (target?.error) throw new ReviewGitError(target.error);
  return target;
}

/** Obtain the actual roles witnessed by the checkpoint, including unconfigured policies. */
export function checkpointReviewRoles(
  ledger: TaskReadAccess,
  attachment: TaskRepoRecord,
  target: NonNullable<ReturnType<typeof phaseReviewWindow>>,
) {
  const checkpoint = target.chain.findLast((entry) => entry.valid);
  if (!checkpoint) return [];
  const read = ledger.db.query<{ role: string }, [string, number]>(
    "SELECT json_extract(payload_json,'$.meta.role') AS role FROM events WHERE task_id=? AND seq=?",
  );
  return [
    ...new Set(
      checkpoint.review_seqs.flatMap((seq) => {
        const role = read.get(attachment.task_id, seq)?.role;
        return role ? [role] : [];
      }),
    ),
  ];
}
