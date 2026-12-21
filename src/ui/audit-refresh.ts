import {
  auditRefreshCandidateLimit,
  auditRefreshHandoffMs,
  auditRefreshTimeMs,
} from "../audit/archive/refresh-budget";
import { auditRefreshCommand, deferAuditRefresh } from "../audit/archive/refresh-process";

/** Refresh synchronously when time allows and hand off bounded candidates after a timeout. */
export function refreshUiAudits(root: string, tasks: string[], deadline = Date.now() + auditRefreshTimeMs) {
  const timeout = deadline - Date.now();
  if (!tasks.length || tasks.length > auditRefreshCandidateLimit) return false;
  if (timeout > auditRefreshHandoffMs) {
    try {
      const result = Bun.spawnSync(
        [...auditRefreshCommand(), root, String(deadline - auditRefreshHandoffMs), "--", ...tasks],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          timeout,
        },
      );
      if (result.exitCode === 0) return result.stdout.toString() === "published";
    } catch {
      // Preserve the original HTTP result if the synchronous worker fails.
    }
  }
  deferAuditRefresh(root, tasks);
  return false;
}

/** Share the single refresh attempt across both authorization reads of a transcript. */
export function sessionAuditRefresh() {
  const deadline = Date.now() + auditRefreshTimeMs;
  let attempted = false;
  return (root: string, task: string) => {
    if (attempted) return false;
    attempted = true;
    return refreshUiAudits(root, [task], deadline);
  };
}
