import { realpathSync } from "node:fs";
import { currentTaskCheckout, resolveTaskCheckout } from "../task-checkout/checkout";
import { hasLocalPushCommit, pushBranchHead } from "../../git/push-refs";
import { hasPushReceipt } from "./push-receipt";
import type { TaskQueryReader } from "../base/read-queries";
import type { TaskRepoRecord } from "../base/types";

/** Read the attached checkout. For push, allow an unregistered checkout with a matching receipt and a locally available commit. */
export function readinessCheckout(ledger: TaskQueryReader, row: TaskRepoRecord, endpoint: string) {
  const root = ledger.workbenchRoot;
  if (endpoint !== "push") return { ...currentTaskCheckout(root, row), registered: true, branchExists: true };
  const { dir: resolvedDir, registered } = resolveTaskCheckout(root, row);
  if (registered) return { ...currentTaskCheckout(root, row), registered, branchExists: true };
  const dir = realpathSync(resolvedDir);
  const { repo, branch } = row;
  const live = pushBranchHead(dir, branch);
  const head = live ?? row.head_sha;
  if (!head || (!live && !hasLocalPushCommit(dir, head)) || !hasPushReceipt(ledger, row, head, dir))
    throw new Error(
      "Missing or changed attached checkout for " +
        repo +
        ":" +
        branch +
        " (requires a matching push-sync receipt)",
    );
  return { dir, head, repo, branch, registered, branchExists: live !== null };
}
