import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runGit } from "../../git/git";
import { installedInstance } from "../../workflow/workflow-config";
import { parentSession, requireActiveParent } from "../child-facts/children";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { ENDPOINT_RANK, VALID_ENDPOINTS, type LedgerReader, type TaskRecord } from "../base/types";
export const childEndpointRank = { local: 0, push: 1, fat: 2 };

export function assertRepoBranchFreeForOpenTask(
  db: Database,
  repo: string,
  branch: string,
  allowedTaskId: string,
): void {
  const conflicts = db
    .query(
      `SELECT t.task_id, t.status FROM tasks t
       INNER JOIN task_repos tr ON t.task_id = tr.task_id
       WHERE canonical_repo(tr.repo) = canonical_repo(?) AND tr.branch = ? AND t.status IN ('OPEN','HANDED_OFF') AND t.task_id != ?`,
    )
    .all(repo, branch, allowedTaskId) as Array<{ task_id: string; status: string }>;
  if (conflicts[0]?.status === "HANDED_OFF") {
    throw new Error(
      "Branch " +
        repo +
        ":" +
        branch +
        " is owned by a handed-off task; run forge ledger resume " +
        conflicts[0].task_id,
    );
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Branch ${repo}:${branch} is already owned by ${conflicts[0].status} task ${conflicts[0].task_id}; close/cancel it or use a separate branch.`,
    );
  }
}

export function resolveBase(
  root: string,
  repo?: string,
  branch?: string,
  worktree?: string | null,
  ref?: string | null,
) {
  if (ref == null) return null;
  if (!repo || !ref.trim()) throw new Error("--base requires an attached repository and a commit reference");
  const dir = branch
    ? resolveTaskCheckout(root, { repo, branch, worktree: worktree ?? null }).dir
    : worktree || join(root, repo);
  if (existsSync(join(dir, ".git"))) {
    const result = runGit(dir, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
    if (!result.code && /^[a-f0-9]{40}$/.test(result.stdout.trim())) return result.stdout.trim();
  }
  throw new Error("Cannot resolve --base to a commit in " + repo + ": " + ref);
}

export function validEndpoint(root: string, endpoint: string) {
  if (VALID_ENDPOINTS.has(endpoint)) return true;
  const instance = installedInstance(root);
  // Standalone historical ledgers may retain this metadata without an installed executor.
  return instance ? instance.delivery.value.endpoint === endpoint : endpoint === "fat";
}

export function requireChildEndpoint(taskId: string, endpoint: string) {
  if (!Object.hasOwn(childEndpointRank, endpoint))
    throw new Error(
      "Invalid endpoint for child task " + taskId + ": " + endpoint + " (expected local, push, or fat)",
    );
}

/** Read the parent's lifecycle anchor in the write transaction and reject a shared session. */
export function requireIndependentChildSession(
  ledger: LedgerReader,
  childId: string,
  parentId: string,
  sessionId?: string | null,
) {
  requireActiveParent(ledger, childId, parentId);
  const parent = parentSession(ledger, parentId);
  if (!parent)
    throw new Error("Parent task " + parentId + " needs a lifecycle session before opening children");
  if (sessionId && sessionId === parent)
    throw new Error(
      `当前会话已绑定父任务 ${parentId}。同需求迭代或 QA 请留在原任务，确需拆分请另开独立会话执行 $subtask。`,
    );
}

export function endpointRank(task: TaskRecord, endpoint: string) {
  return task.parent_task_id
    ? (childEndpointRank[endpoint as keyof typeof childEndpointRank] ?? ENDPOINT_RANK.prod)
    : (ENDPOINT_RANK[endpoint] ?? ENDPOINT_RANK.prod);
}
