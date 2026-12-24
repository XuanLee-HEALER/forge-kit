import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { originFetchDefaultBranch, pushRemoteDefaultBranch } from "../../git/default-branch";
import { locateRepo } from "../../workbench/locate-repo";
import { getCanonicalGitCommonDir } from "../../git/git-cmd";
import { canonicalRepoPath, loadWorkbenchConfig } from "../../workbench/config";
import { resolveInstance } from "../../workbench/instance";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { lifecycleSession } from "../base/session";
import type { ExactPlan } from "../delivery-plan/ship-actions";
import type { LedgerReader } from "../base/types";

type BranchTarget = {
  repo: string;
  branch: string | undefined;
  dir?: string;
  pushRemote?: string;
  defaultTarget?: boolean;
};
export type DeliveryCaller = { session?: string | null; workdirs?: string[] };

/** Identify an active child through its latest ownership anchor, including tasks with no attachments. */
export function sessionChildTask(db: Database, session?: string | null): string | undefined {
  if (!session?.trim()) return;
  return db
    .query<{ task_id: string }, [string]>(
      `SELECT t.task_id FROM tasks t JOIN events e ON e.task_id=t.task_id
       WHERE t.parent_task_id IS NOT NULL AND t.status IN ('OPEN','HANDED_OFF')
       AND e.session_id=? AND e.seq=(SELECT MAX(a.seq) FROM events a WHERE a.task_id=t.task_id
         AND a.event_type IN ('TASK_OPENED','TASK_REOPENED')) ORDER BY e.id DESC LIMIT 1`,
    )
    .get(session)?.task_id;
}

/** Recognize one active checkout owner by branch and Git common directory, including worktree aliases. */
export function checkoutChildTask(ledger: LedgerReader, dir: string, branch: string): string | undefined {
  const rows = ledger.db
    .query<{ task_id: string; parent_task_id: string | null; repo: string }, [string]>(
      `SELECT DISTINCT t.task_id,t.parent_task_id,canonical_repo(r.repo) AS repo
       FROM tasks t JOIN task_repos r USING(task_id)
       WHERE t.status IN ('OPEN','HANDED_OFF') AND r.branch=?`,
    )
    .all(branch);
  if (!rows.some((row) => row.parent_task_id)) return;
  const common = getCanonicalGitCommonDir(dir);
  if (!common) return;
  const repos = new Map<string, boolean>();
  const tasks = new Map<string, string | null>();
  for (const row of rows) {
    if (!repos.has(row.repo)) {
      const attached = getCanonicalGitCommonDir(resolve(ledger.workbenchRoot, row.repo));
      repos.set(row.repo, attached === common);
    }
    if (repos.get(row.repo)) tasks.set(row.task_id, row.parent_task_id);
    if (tasks.size > 1) return;
  }
  for (const [id, parent] of tasks) if (parent) return id;
}

/** Main branches include conventional names, the repository default, and instance protection. */
export function childProtectedBranch(
  branch: string,
  protectedBranches: string[],
  defaultBranch?: string | null,
) {
  const name = branch.replace(/^(?:refs\/)?heads\//, "");
  return (
    name === "main" ||
    name === "master" ||
    name === defaultBranch ||
    protectedBranches.some((ref) => ref.replace(/^(?:refs\/)?heads\//, "") === name)
  );
}

/** Match the delivery source, trusted session or unique real checkout against child ownership. */
function childDeliveryScope(ledger: LedgerReader, tasks: readonly string[], caller: DeliveryCaller) {
  const { db, workbenchRoot } = ledger;
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
  if (version === undefined || version < 7) return;
  const bound = [...new Set(tasks)].map((id) => ledger.getTask(id)).filter((task) => task?.parent_task_id);
  const sessions = new Set([
    caller.session,
    lifecycleSession(),
    process.env.FORGE_SESSION_ID,
    process.env.CODEX_SESSION_ID,
  ]);
  const actor = [...sessions].map((session) => sessionChildTask(db, session)).find(Boolean);
  let child = bound[0]?.task_id ?? actor;
  if (
    !child &&
    db
      .query(
        "SELECT 1 FROM tasks WHERE parent_task_id IS NOT NULL AND status IN ('OPEN','HANDED_OFF') LIMIT 1",
      )
      .get()
  ) {
    for (const dir of caller.workdirs ?? [process.cwd()]) {
      const checkout = locateRepo(workbenchRoot, dir);
      if (checkout && !checkout.isDetached)
        child = checkoutChildTask(ledger, checkout.checkoutDir, checkout.branch);
      if (child) break;
    }
  }
  return child ? { child, bound } : undefined;
}

/** Check whether this caller or task activates child delivery restrictions before resolving actions. */
export function childDeliveryApplies(ledger: LedgerReader, tasks: readonly string[], caller: DeliveryCaller) {
  return !!childDeliveryScope(ledger, tasks, caller);
}

/** Enforce child restrictions on the caller and on every bound source before authorizing a delivery. */
export function requireChildDelivery(
  ledger: LedgerReader,
  tasks: readonly string[],
  options: DeliveryCaller & {
    endpoint?: string;
    branches?: BranchTarget[];
    production?: boolean;
    stages?: string[];
    pendingStages?: boolean;
    tags?: { tag: string }[];
  },
) {
  const scope = childDeliveryScope(ledger, tasks, options);
  if (!scope) return;
  const { child, bound } = scope;
  const { workbenchRoot } = ledger;
  function reject(reason: string): never {
    throw new Error("Child task " + child + " cannot authorize delivery: " + reason);
  }
  const { endpoint } = options;
  if (options.production || (endpoint && !["local", "push", "fat"].includes(endpoint)))
    reject("production or protected endpoint " + (endpoint ?? "action"));
  if (endpoint === "fat" || endpoint === "push") {
    const instance = resolveInstance(workbenchRoot);
    if (instance.delivery.value.endpoint !== endpoint || bound.some((task) => task?.endpoint !== endpoint))
      reject("endpoint " + endpoint + " is outside the task and instance delivery configuration");
    const stages = options.pendingStages ? instance.delivery.value.stages : options.stages;
    if (
      stages?.some((id) => {
        const stage = instance.stages.get(id);
        return (
          !stage ||
          stage.source === "core" ||
          instance.actions.get(stage.value.action)?.value.purpose === "prod-write"
        );
      })
    )
      reject("a stage can write to production or is not registered");
  }
  if (options.tags?.length || options.branches?.length) {
    const { protected_branches, prod_tag_patterns } = loadWorkbenchConfig(workbenchRoot).guard;
    if (options.tags?.some(({ tag }) => prod_tag_patterns.some((pattern) => new RegExp(pattern).test(tag))))
      reject("production tag");
    const defaults = new Map<string, string | null>();
    for (const target of options.branches ?? []) {
      const repo = canonicalRepoPath(workbenchRoot, target.repo);
      const branch = target.branch;
      const denied = "protected or unresolved target branch " + (branch ?? "for " + repo);
      if (!branch || target.defaultTarget || childProtectedBranch(branch, protected_branches)) reject(denied);
      const dir = target.dir ?? resolve(workbenchRoot, repo);
      const key = JSON.stringify([dir, target.pushRemote]);
      if (!defaults.has(key)) {
        defaults.set(
          key,
          target.pushRemote ? pushRemoteDefaultBranch(dir, target.pushRemote) : originFetchDefaultBranch(dir),
        );
      }
      const primary = defaults.get(key);
      if (!primary || childProtectedBranch(branch, [], primary)) reject(denied);
    }
  }
}

/** Check the resolved targets and operations of an exact plan, including plans prepared earlier. */
export function requireChildShipPlan(
  ledger: LedgerReader,
  task: string,
  plan: ExactPlan,
  caller: DeliveryCaller = {},
) {
  if (!childDeliveryApplies(ledger, [task], caller)) return;
  const branches: BranchTarget[] = [];
  const stages: string[] = [];
  let production = false;
  for (const action of plan.actions) {
    if (action.kind === "push" || action.kind === "pr") {
      const pin = plan.pins.find((pin) => pin.repo === action.repo);
      const row = ledger.getTaskRepos(task).find((r) => r.repo === action.repo && r.branch === pin?.branch);
      if (!row) throw new Error("Cannot verify child plan checkout for " + action.repo);
      const { dir, registered } = resolveTaskCheckout(ledger.workbenchRoot, row);
      if (!registered) throw new Error("Cannot verify child plan checkout for " + action.repo);
      branches.push({
        repo: action.repo,
        branch: action.kind === "push" ? action.ref : action.base,
        dir,
        pushRemote: action.kind === "push" ? action.remote : undefined,
      });
    } else if (action.kind === "stage") {
      production ||= action.target !== "fat";
      stages.push(action.stage);
    } else production = true;
  }
  requireChildDelivery(ledger, [task], { ...caller, endpoint: plan.endpoint, branches, production, stages });
}
