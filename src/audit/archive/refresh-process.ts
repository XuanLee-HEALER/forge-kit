import { resolve } from "node:path";
import { validAuditTask } from "../../ledger/archive/files-path-read";
import {
  auditRefreshBackgroundMs,
  auditRefreshCandidateLimit,
  auditRefreshWorkerCommand,
} from "../../rollout/refresh-budget";

/** Resolve the CLI inside this same source tree or distribution, independent of the target workbench. */
export function auditRefreshCommand() {
  const entry = resolve(
    import.meta.dir,
    import.meta.file === "refresh-process.ts" ? "../../bin/cli.ts" : "cli.js",
  );
  return [process.execPath, entry, auditRefreshWorkerCommand];
}

/** Start an independent bounded worker; the worker revalidates task ownership and eligibility. */
export function deferAuditRefresh(root: string, tasks: string[], explicitSession?: string) {
  const candidates = [...new Set(tasks.filter(validAuditTask))];
  if (!candidates.length || candidates.length > auditRefreshCandidateLimit) return;
  try {
    const args = [
      ...auditRefreshCommand(),
      resolve(root),
      String(Date.now() + auditRefreshBackgroundMs),
      "--background",
    ];
    if (explicitSession !== undefined) args.push("--session=" + explicitSession);
    Bun.spawn([...args, "--", ...candidates], {
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).unref();
  } catch {
    // Keep the currently readable archive if the worker cannot start.
  }
}
