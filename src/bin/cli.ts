import { auditRefreshWorkerFlag } from "../audit/archive/refresh-budget";
import { runForgeCli } from "../cli/cli";

/** Dispatch the private archive worker before entering the general CLI command tree. */
async function main() {
  if (process.argv[2] === auditRefreshWorkerFlag) {
    const { runAuditRefreshWorker } = await import("../audit/archive/refresh-worker");
    runAuditRefreshWorker(process.argv.slice(3));
  } else await runForgeCli();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
