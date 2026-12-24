import { commitRevisionArguments, resolvedCommitOid } from "../../git/commit-revision";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { checkoutDefaultBranch } from "../../git/default-branch";
import { offlineGitInvocation, runProcess } from "../../git/git";
import { getCanonicalGitCommonDir } from "../../git/git-cmd";
import { requireActiveParent } from "./children";
import type { LedgerReader, TaskRecord, TaskRepoRecord } from "../base/types";

type Attachment = Pick<TaskRepoRecord, "repo" | "branch">;

function readGit(dir: string, args: string[]) {
  const { argv, env } = offlineGitInvocation(dir, args);
  return runProcess(argv, { env, timeoutMs: 3000 });
}

function commit(dir: string, ref: string): string | null {
  const result = readGit(dir, commitRevisionArguments(ref));
  return result.termination ? null : resolvedCommitOid(result);
}

function contains(dir: string, from: string, to: string) {
  if (from === to) return true;
  const answer = readGit(dir, ["merge-base", "--is-ancestor", from, to]);
  return !answer.code && !answer.termination;
}

/** Linked worktrees have distinct paths but share branch ownership and object history. */
export function sameRepository(
  ledger: Pick<LedgerReader, "workbenchRoot">,
  repo: string,
  common: string | null,
  other: string,
) {
  return (
    repo === other ||
    (common !== null && common === getCanonicalGitCommonDir(join(ledger.workbenchRoot, other)))
  );
}

/** Prove a child branch belongs to a local workbench repository and forks from an eligible parent head. */
export function proveChildAttachment(
  ledger: LedgerReader,
  task: Pick<TaskRecord, "task_id" | "parent_task_id">,
  { repo, branch }: Attachment,
  dir: string,
  base: string | null,
) {
  const parent = requireActiveParent(ledger, task.task_id, task.parent_task_id!);
  const label = repo + ":" + branch;
  const primary = join(ledger.workbenchRoot, repo);
  const common = getCanonicalGitCommonDir(primary);
  const relativeCommon = common && relative(realpathSync(ledger.workbenchRoot), common);
  if (
    relativeCommon === null ||
    relativeCommon === ".." ||
    relativeCommon.startsWith(".." + sep) ||
    isAbsolute(relativeCommon) ||
    common !== getCanonicalGitCommonDir(dir)
  ) {
    throw new Error("Cannot verify workbench Git repository for child attachment " + label);
  }
  if (branch === "main" || branch === "master")
    throw new Error("Child task requires a short branch; protected branch " + label);
  const defaultBranch = checkoutDefaultBranch(dir);
  if (defaultBranch === null) throw new Error("Cannot prove the default branch of " + repo);
  if (branch === defaultBranch)
    throw new Error("Child task requires a short branch; default branch " + label);
  const head = commit(dir, "refs/heads/" + branch);
  if (!head) throw new Error("Cannot resolve child branch refs/heads/" + branch + " in " + repo);
  const ownBase = base === null ? null : commit(dir, base);
  if (base !== null && !ownBase) throw new Error("Cannot resolve child base " + base + " in " + repo);
  const parents = ledger
    .getTaskRepos(parent.task_id)
    .filter((mount) => sameRepository(ledger, repo, common, mount.repo));
  if (parents.some((mount) => mount.branch === branch))
    throw new Error("Child branch " + label + " is also attached to parent task " + parent.task_id);
  if (!parents.length) return { base: ownBase ?? head, head, parentSource: null };
  const eligible: { base: string; parentSource: Attachment }[] = [];
  for (const mount of parents) {
    const parentHead = commit(dir, "refs/heads/" + mount.branch);
    if (!parentHead) throw new Error("Cannot resolve parent branch " + mount.repo + ":" + mount.branch);
    const start = ownBase ?? parentHead;
    if (contains(dir, start, parentHead) && contains(dir, start, head))
      eligible.push({ base: start, parentSource: { repo: mount.repo, branch: mount.branch } });
  }
  if (eligible.length > 1)
    throw new Error("Ambiguous parent branch for child base in " + label + " on " + parent.task_id);
  if (!eligible.length)
    throw new Error("Child base must be reachable from a parent branch and an ancestor of " + label);
  return { ...eligible[0], head };
}

/** Prevent a parent attachment from sharing an active child's branch through a worktree alias. */
export function requireFreeParentAttachment(
  ledger: LedgerReader,
  parentId: string,
  { repo, branch }: Attachment,
) {
  const children = ledger.db
    .query<{ repo: string; task_id: string }, [string, string]>(
      `SELECT r.repo, c.task_id FROM tasks c JOIN task_repos r USING(task_id)
       WHERE c.parent_task_id=? AND c.status IN ('OPEN', 'HANDED_OFF') AND r.branch=?`,
    )
    .all(parentId, branch);
  if (!children.length) return;
  const common = getCanonicalGitCommonDir(join(ledger.workbenchRoot, repo));
  const child = children.find((mount) => sameRepository(ledger, repo, common, mount.repo));
  if (child)
    throw new Error("Parent branch " + repo + ":" + branch + " is owned by child task " + child.task_id);
}
