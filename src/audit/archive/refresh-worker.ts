import { isAbsolute } from "node:path";
import { refreshAudit } from "./refresh";
import { auditRefreshCandidateLimit, auditRefreshTimeMs, createRefreshBudget } from "./refresh-budget";

/** Process one bounded refresh request and write a success marker only when a batch was published. */
export function runAuditRefreshWorker(root: string, rawDeadline: string, tasks: string[]): void {
  const now = Date.now();
  const deadline = Number(rawDeadline);
  if (
    !root ||
    !isAbsolute(root) ||
    !Number.isSafeInteger(deadline) ||
    deadline <= now ||
    deadline > now + auditRefreshTimeMs ||
    !tasks.length ||
    tasks.length > auditRefreshCandidateLimit
  )
    return;
  const budget = createRefreshBudget({ deadline });
  let published = false;
  for (const task of tasks) {
    if (Date.now() >= deadline) break;
    if (refreshAudit(root, task, budget)) published = true;
  }
  if (published) process.stdout.write("published");
}
