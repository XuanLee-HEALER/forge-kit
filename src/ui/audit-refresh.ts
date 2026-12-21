import { resolve } from "node:path";
import {
  auditRefreshCandidateLimit,
  auditRefreshTimeMs,
  auditRefreshWorkerCommand,
} from "../audit/archive/refresh-budget";

/** Run only the release's archive refresher. A registered workbench never selects the executable. */
export function refreshUiAudits(root: string, tasks: string[], deadline = Date.now() + auditRefreshTimeMs) {
  const timeout = deadline - Date.now();
  if (timeout <= 0 || !tasks.length || tasks.length > auditRefreshCandidateLimit) return false;
  const entry = resolve(
    import.meta.dir,
    import.meta.file === "audit-refresh.ts" ? "../bin/cli.ts" : "cli.js",
  );
  try {
    const result = Bun.spawnSync(
      [process.execPath, entry, auditRefreshWorkerCommand, root, String(deadline), "--", ...tasks],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout,
      },
    );
    return result.exitCode === 0 && result.stdout.toString() === "published";
  } catch {
    return false;
  }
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
