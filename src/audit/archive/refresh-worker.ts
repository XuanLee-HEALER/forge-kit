import { isAbsolute } from "node:path";
import { validAuditTask } from "../../ledger/archive/files-path-read";
import { refreshAudit } from "../../ledger/archive/refresh";
import {
  auditRefreshBackgroundMs,
  auditRefreshCandidateLimit,
  auditRefreshLargeBytes,
  auditRefreshTimeMs,
  createRefreshBudget,
} from "../../rollout/refresh-budget";
import { withAuditRefreshLock } from "./refresh-lock";
import { deferAuditRefresh } from "./refresh-process";

type WorkerOptions = { background?: boolean; session?: string };

/** Process a bounded refresh request and write a success marker only when a batch was published. */
export function runAuditRefreshWorker(
  root: string,
  rawDeadline: string,
  tasks: string[],
  { background, session }: WorkerOptions,
): void {
  const now = Date.now();
  const deadline = Number(rawDeadline);
  if (
    !isAbsolute(root) ||
    !Number.isSafeInteger(deadline) ||
    deadline <= now - auditRefreshBackgroundMs ||
    deadline > now + (background ? auditRefreshBackgroundMs : auditRefreshTimeMs) ||
    (session !== undefined &&
      (!background || !session || session.length > 512 || /[\x00-\x1f\x7f]/.test(session))) ||
    !tasks.length ||
    tasks.length > auditRefreshCandidateLimit ||
    !tasks.every(validAuditTask)
  )
    return;
  if (background) {
    // Reject stale launches before granting an independent attempt budget to each task.
    if (deadline <= now) return;
    for (const task of new Set(tasks)) {
      const taskDeadline = Date.now() + auditRefreshBackgroundMs;
      try {
        withAuditRefreshLock(root, task, (canonical) => {
          refreshAudit(
            canonical,
            task,
            createRefreshBudget({ deadline: taskDeadline, bytes: auditRefreshLargeBytes, candidates: 1 }),
            session,
          );
        });
      } catch {
        // A later qualified read can retry a failed or contended worker.
      }
    }
    return;
  }
  const budget = createRefreshBudget({ deadline });
  const deferred: string[] = [];
  let published = false;
  for (const task of new Set(tasks)) {
    if (refreshAudit(root, task, budget, undefined, () => deferred.push(task))) published = true;
  }
  deferAuditRefresh(root, deferred);
  if (published) process.stdout.write("published");
}
