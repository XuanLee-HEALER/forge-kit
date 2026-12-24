import { join } from "node:path";
import { isOid, offlineGitInvocation, runProcess } from "../../git/git";
import { getCanonicalGitCommonDir } from "../../git/git-cmd";
import { isGitAncestor, readGitBranchHead, resolveGitCommit } from "../../git/range-changes";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import type { TaskReadAccess, TaskRecord, TaskRepoRecord } from "../base/types";

type Source = Pick<TaskRepoRecord, "repo" | "branch">;

function matchingSource(
  ledger: TaskReadAccess,
  task: TaskRecord,
  attachment: TaskRepoRecord,
  common: string,
): Source | undefined {
  const sameRepo = (mount: Source) => {
    if (mount.repo === attachment.repo) return true;
    const identity = getCanonicalGitCommonDir(join(ledger.workbenchRoot, mount.repo));
    if (!identity) throw new Error("Cannot verify parent repository identity");
    return identity === common;
  };
  const first = ledger.db
    .query<{ id: number; payload_json: string }, [string, string, string]>(
      `SELECT id,payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?)
       AND branch=? AND event_type='REPO_ATTACHED' ORDER BY seq LIMIT 1`,
    )
    .get(task.task_id, attachment.repo, attachment.branch);
  if (first) {
    const payload = JSON.parse(first.payload_json) as { parent_source?: Source | null };
    if (payload.parent_source) {
      const source = payload.parent_source;
      if (!sameRepo(source) || !source.branch) throw new Error("Invalid recorded parent attachment");
      return source;
    }
    if (payload.parent_source === undefined) {
      // Older events did not name the parent source. Prefer the attachment active at the original fork.
      const events = ledger.db
        .query<Source & { event_type: string }, [string, number]>(
          `SELECT canonical_repo(repo) AS repo,branch,event_type FROM events
           WHERE task_id=? AND id<? AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') ORDER BY id`,
        )
        .all(task.parent_task_id!, first.id);
      const historical = new Map<string, Source>();
      for (const event of events) {
        if (!sameRepo(event)) continue;
        const key = JSON.stringify([event.repo, event.branch]);
        if (event.event_type === "REPO_DETACHED") historical.delete(key);
        else historical.set(key, { repo: event.repo, branch: event.branch });
      }
      if (historical.size === 1) return [...historical.values()][0];
      if (historical.size > 1) throw new Error("Ambiguous parent attachment at the child fork");
    }
  }
  const parents = ledger.getTaskRepos(task.parent_task_id!).filter(sameRepo);
  if (parents.length > 1) throw new Error("Ambiguous parent attachment");
  return parents[0];
}

function readGraph(dir: string, args: string[]) {
  const { argv, env } = offlineGitInvocation(dir, args);
  env.GIT_GRAFT_FILE = "/dev/null";
  argv.splice(argv.length - args.length, 0, "-c", "advice.graftFileDeprecated=false");
  const result = runProcess(argv, { env, timeoutMs: 3000 });
  if (result.code || result.termination || result.stderr)
    throw new Error("Unable to read complete Git history");
  return result.stdout.trim();
}

/** Detect a shared post-fork commit without relying on checkout HEAD, first-parent history or patch similarity. */
export function childHistoryGap(
  ledger: TaskReadAccess,
  task: TaskRecord,
  attachment: TaskRepoRecord,
  head: string | null,
): string | undefined {
  if (!task.parent_task_id || !["OPEN", "HANDED_OFF"].includes(task.status)) return;
  const label = attachment.repo + ":" + attachment.branch;
  try {
    if (!ledger.getTask(task.parent_task_id)) throw new Error("Parent task is missing");
    const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
    const common = getCanonicalGitCommonDir(dir);
    if (!common) throw new Error("Missing Git repository identity");
    const source = matchingSource(ledger, task, attachment, common);
    if (!source) return;
    if (!attachment.base_sha || !head) throw new Error("Missing child baseline or candidate commit");
    if (readGraph(dir, ["rev-parse", "--is-shallow-repository"]) !== "false")
      throw new Error("Shallow Git history");
    const base = resolveGitCommit(dir, attachment.base_sha);
    const candidate = resolveGitCommit(dir, head);
    const parent = readGitBranchHead(dir, source.branch);
    if (!isGitAncestor(dir, base, parent) || !isGitAncestor(dir, base, candidate))
      throw new Error("P0 is not an ancestor of both branch tips");
    if (parent === base || candidate === base) return;
    const shared = readGraph(dir, ["merge-base", "--all", parent, candidate]).split("\n");
    if (!shared.length || shared.some((sha) => !isOid(sha))) throw new Error("Invalid Git merge bases");
    const introduced = shared.find((sha) => !isGitAncestor(dir, sha, base));
    if (introduced)
      return (
        `Child task history violation in ${label}: parent branch ${source.branch} contains shared post-P0 commit ${introduced} (P0 ${base}). ` +
        "Restore the child branch to only child-task commits. The parent task must perform integration."
      );
  } catch {
    return `Cannot verify child task history for ${label}: parent branch, P0 or candidate Git evidence is missing or ambiguous.`;
  }
}
