import { latestSweepMergeObservation, sweepManagedTasks } from "../ledger/domain-queries/sweep-ownership";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isOid, runGit } from "../git/git";
import { checkoutOriginUrls } from "../git/git-pin";
import { repoOrigin } from "../git/remote";
import { inspectPr, originPrNumber } from "../ledger/delivery-plan/pr";
import { Ledger } from "../ledger/store";
import { ledgerDbPath, type TaskRepoRecord } from "../ledger/base/types";
import { parseGitRemoteRepo } from "../command-analysis/gh-remote";
import { canonicalRepoPath, type loadWorkbenchConfig } from "../workbench/config";
import { defaultGitRef, keptGitBranches, queryOpenPrs, readGitRefs, readGitWorktrees } from "./wb-git-probe";

export const LOCAL = "refs/heads/";
export const REMOTE = "refs/remotes/origin/";
export const DEFAULT_KEEP_RE = "^(main|master)$";

export type SweepOptions = {
  apply: boolean;
  taskIds?: string[];
  repo?: string;
  keepPattern?: string;
  fetch?: boolean;
  includeUnregistered?: boolean;
};

export type Branch = { repo: string; branch: string };
export type Operation = Branch & { sha: string; kind: "local" | "remote" | "worktree"; path?: string };
type GitRef = NonNullable<ReturnType<typeof readGitRefs>>[number];
type Candidate = { local?: GitRef; remote?: GitRef; merged: Set<string> };
type MergeReceipt = { head: string; base: string; target: string; url: string };
export type ObservedMerge = Branch & MergeReceipt;

/** Serialize repository and branch as an unambiguous ownership key. */
export function branchKey(repo: string, branch: string) {
  return JSON.stringify([repo, branch]);
}

/** Read the latest tool-authored merge observation for the attachment's recorded head. */
function mergeReceipt(ledger: Ledger, attachment: TaskRepoRecord): MergeReceipt | undefined {
  const { task_id, repo, branch, head_sha, attached_at } = attachment;
  if (!head_sha || !isOid(head_sha)) return;
  const event = latestSweepMergeObservation(ledger.db, task_id, repo, branch, head_sha, attached_at);
  if (!event) return;
  const { status, summary, meta } = JSON.parse(event.payload_json);
  if (
    status === "pass" &&
    meta?.state === "MERGED" &&
    meta.pr_head_oid === head_sha &&
    typeof meta.pr_url === "string" &&
    meta.pr_url === summary &&
    typeof meta.base_branch === "string" &&
    typeof meta.target_oid === "string" &&
    isOid(meta.target_oid)
  )
    return { head: head_sha, base: meta.base_branch, target: meta.target_oid, url: meta.pr_url };
}

/** Validate the entire selection and capture branch ownership in one read-only ledger snapshot. */
export function ledgerScope(root: string, taskIds: string[], closingTaskId?: string) {
  const scope = {
    closed: new Map<string, Set<string>>(),
    receipts: new Map<string, MergeReceipt[]>(),
    protectedRefs: new Set<string>(),
    protectedWorktrees: new Set<string>(),
    closingTip: undefined as string | undefined,
  };
  if (taskIds.some((id) => !id.trim())) throw new Error("--task requires a nonempty CLOSED task ID");
  if (!existsSync(ledgerDbPath(root))) {
    if (taskIds.length) throw new Error("Task not found: " + taskIds[0]);
    return scope;
  }
  const ledger = new Ledger(root, { readonly: true });
  try {
    ledger.db.run("BEGIN");
    for (const id of taskIds) {
      const task = ledger.getTask(id);
      if (!task) throw new Error("Task not found: " + id);
      if (id === closingTaskId && task.status === "OPEN") scope.closingTip = task.tip_hash;
      else if (task.status !== "CLOSED" || id === closingTaskId)
        throw new Error("Sweep requires a CLOSED task: " + id);
    }
    const selected = new Set(taskIds);
    const managed = sweepManagedTasks(ledger.db);
    for (const task of managed) {
      const closed = task.status === "CLOSED" || task.task_id === closingTaskId;
      if (closed && selected.size && !selected.has(task.task_id)) continue;
      for (const row of ledger.getTaskRepos(task.task_id)) {
        const repo = canonicalRepoPath(root, row.repo);
        if (closed) {
          const branches = scope.closed.get(repo) ?? new Set<string>();
          branches.add(row.branch);
          scope.closed.set(repo, branches);
          const receipt = mergeReceipt(ledger, row);
          if (receipt) {
            const key = branchKey(repo, row.branch);
            const receipts = scope.receipts.get(key) ?? [];
            receipts.push(receipt);
            scope.receipts.set(key, receipts);
          }
        } else {
          scope.protectedRefs.add(branchKey(repo, row.branch));
          if (row.worktree)
            scope.protectedWorktrees.add(
              existsSync(row.worktree) ? realpathSync(row.worktree) : resolve(root, row.worktree),
            );
        }
      }
    }
    if (ledger.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runbooks'").get()) {
      const destinations = ledger.db
        .query<{ repo: string; ref: string }, []>(
          `SELECT DISTINCT json_extract(action.value,'$.repo') AS repo, json_extract(action.value,'$.ref') AS ref
         FROM runbooks, json_each(actions_json,'$.exact.actions') AS action
         WHERE json_extract(action.value,'$.remote')='origin' AND json_extract(action.value,'$.ref') LIKE 'refs/heads/%'`,
        )
        .all();
      for (const { repo, ref } of destinations)
        scope.protectedRefs.add(branchKey(canonicalRepoPath(root, repo), ref.slice(LOCAL.length)));
    }
  } finally {
    ledger.closeDb();
  }
  return scope;
}

/** Accept one effective push URL only when both directions resolve to the proved hosted origin. */
export function provedPushUrl(path: string, origin: ReturnType<typeof repoOrigin>): string | undefined {
  if (!origin) return;
  const urls = checkoutOriginUrls(path);
  const expected = JSON.stringify(origin);
  if (urls?.every((url) => JSON.stringify(parseGitRemoteRepo(url)) === expected)) return urls[1];
}

/** Resolve a repository's sweep protections. Incomplete Git or PR observations cannot authorize writes. */
export function repoSnapshot(
  root: string,
  repo: string,
  guard: ReturnType<typeof loadWorkbenchConfig>["guard"],
) {
  const path = join(root, repo);
  const integration = defaultGitRef(path);
  const tracking = integration.startsWith("origin/");
  const target = tracking ? integration.slice("origin/".length) : integration;
  const headRef = (tracking ? REMOTE : LOCAL) + target;
  const remoteUrl = runGit(path, ["remote", "get-url", "origin"]);
  if (remoteUrl.code !== 0) {
    const configured = runGit(path, ["remote"]);
    if (configured.code !== 0 || configured.stdout.split("\n").includes("origin")) return null;
  }
  const origin = repoOrigin(path);
  if (
    !origin &&
    remoteUrl.code === 0 &&
    remoteUrl.stdout.includes(":") &&
    !remoteUrl.stdout.startsWith("file://")
  )
    return null;
  const pullRequests = queryOpenPrs(path, origin);
  const pushUrl = provedPushUrl(path, origin);
  const email = runGit(path, ["config", "user.email"]).stdout.trim();
  const worktrees = readGitWorktrees(root, path);
  if (!worktrees || pullRequests.status === "unknown") return null;
  return {
    path,
    headRef,
    target,
    origin,
    pushUrl,
    email,
    worktrees,
    hasOpenPr: pullRequests.status === "ok",
    openHeads: new Set((pullRequests.prs ?? []).map((pr) => pr.headRefName)),
    kept: keptGitBranches(target, guard),
  };
}

export type Snapshot = NonNullable<ReturnType<typeof repoSnapshot>>;

/** Accept a ledger receipt when its observed target commit is still on the integration ref. */
export function ledgerMergedTips(snapshot: Snapshot, receipts: MergeReceipt[], tips: string[]) {
  const merged = new Set<string>();
  if (!snapshot.origin) return merged;
  for (const receipt of receipts) {
    if (
      tips.includes(receipt.head) &&
      receipt.base === snapshot.target &&
      originPrNumber(snapshot.origin, receipt.url) &&
      runGit(snapshot.path, ["merge-base", "--is-ancestor", receipt.target, snapshot.headRef]).code === 0
    )
      merged.add(receipt.head);
  }
  return merged;
}

/** A merged PR supplies evidence only for its own origin, target, branch and exact tip. */
export function mergedPr(
  snapshot: Snapshot,
  branch: string,
  includeMergeCommit = false,
): { head: string; target?: string; url: string } | undefined {
  if (!snapshot.origin) return;
  try {
    const pr = inspectPr(snapshot.path, branch, undefined, process.env, 20_000, {
      bin: process.env.FORGE_GH_BIN || "gh",
      baseOid: includeMergeCommit,
    });
    if (pr.state !== "MERGED" || pr.baseRefName !== snapshot.target) return;
    const target = pr.mergeCommit?.oid;
    return { head: pr.headRefOid, target: isOid(target) ? target : undefined, url: pr.url };
  } catch {
    // The caller reports that exact-tip merge evidence could not be established.
  }
}

/** Require the hosted origin, configured organization and author email to establish remote ownership. */
export function remoteOwned(snapshot: Snapshot, row: GitRef, org?: string): boolean {
  return Boolean(
    snapshot.hasOpenPr &&
      snapshot.pushUrl &&
      org &&
      snapshot.origin?.owner === org.toLowerCase() &&
      snapshot.email &&
      row.mail === snapshot.email,
  );
}

/** Confirm the linked worktree belongs to this branch at its observed tip and is clean. */
export function worktreeReady(path: string, branch: string, sha: string): boolean {
  const symbol = runGit(path, ["symbolic-ref", "HEAD"]);
  const head = runGit(path, ["rev-parse", "--verify", "HEAD"]);
  const status = runGit(
    path,
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    10_000,
    true,
  );
  return (
    symbol.code === 0 &&
    symbol.stdout.trim() === LOCAL + branch &&
    head.code === 0 &&
    head.stdout.trim() === sha &&
    status.code === 0 &&
    !status.stdout.trim()
  );
}

/** Build an exact-tip cleanup plan, retaining the ancestor scan for ordinary merges. */
export function planRepository(
  snapshot: Snapshot,
  repo: string,
  scope: ReturnType<typeof ledgerScope>,
  opts: SweepOptions,
  keep: RegExp,
  org: string | undefined,
  report: (message: string) => void,
  skippedOpenTasks: Set<string>,
  observeMerge?: (proof: ObservedMerge) => void,
): Operation[] {
  const branches = new Map<string, Candidate>();
  const selected = scope.closed.get(repo) ?? new Set<string>();
  const get = (branch: string) => {
    const existing = branches.get(branch);
    if (existing) return existing;
    const created: Candidate = { merged: new Set() };
    branches.set(branch, created);
    return created;
  };
  for (const [prefix, kind] of [
    [LOCAL, "local"],
    [REMOTE, "remote"],
  ] as const) {
    const patterns = opts.taskIds?.length ? [...selected].map((branch) => prefix + branch) : [prefix];
    for (const pattern of patterns) {
      const merged = readGitRefs(snapshot.path, pattern, snapshot.headRef);
      if (!merged) {
        report(`${repo}: unable to verify merged refs, skipped`);
        return [];
      }
      for (const row of merged) {
        if (row.symbolic || (opts.taskIds?.length && row.ref !== pattern)) continue;
        const candidate = get(row.ref.slice(prefix.length));
        candidate[kind] = row;
        candidate.merged.add(row.sha);
      }
    }
    for (const branch of selected) {
      const ref = prefix + branch;
      const row = readGitRefs(snapshot.path, ref)?.find((row) => row.ref === ref && !row.symbolic);
      if (row) get(branch)[kind] = row;
    }
  }

  const plan: Operation[] = [];
  for (const [branch, { local, remote, merged }] of branches) {
    const label = `${repo}:${branch}`;
    if (snapshot.kept.has(branch) || keep.test(branch)) {
      if (selected.has(branch)) report(`${label}: protected branch, skipped`);
      continue;
    }
    if (snapshot.openHeads.has(branch)) {
      report(`${label}: open PR, skipped`);
      continue;
    }
    const holders = snapshot.worktrees.filter((wt) => wt.branch === branch);
    const holder = holders[0];
    if (
      scope.protectedRefs.has(branchKey(repo, branch)) ||
      holders.some((wt) => scope.protectedWorktrees.has(wt.path))
    ) {
      skippedOpenTasks.add(label);
      if (holder)
        report(`${repo}: worktree ${holder.relPath} (${branch}) protected by active task ledger, skipped`);
      else report(`${label}: protected by active task ledger, skipped`);
      continue;
    }
    const owned = remote && remoteOwned(snapshot, remote, org) ? remote : undefined;
    if (remote && !owned && (selected.has(branch) || (snapshot.origin && !snapshot.pushUrl)))
      report(`${label}: remote branch ownership could not be verified, skipped remote ref`);
    if (!local && !owned) continue;
    const pending = [local, owned].flatMap((row) => (row && !merged.has(row.sha) ? [row.sha] : []));
    for (const tip of ledgerMergedTips(snapshot, scope.receipts.get(branchKey(repo, branch)) ?? [], pending))
      merged.add(tip);
    if (selected.has(branch) && pending.some((tip) => !merged.has(tip))) {
      const pr = mergedPr(snapshot, branch, Boolean(observeMerge));
      if (pr && pending.includes(pr.head)) {
        merged.add(pr.head);
        if (
          observeMerge &&
          pr.target &&
          runGit(snapshot.path, ["merge-base", "--is-ancestor", pr.target, snapshot.headRef]).code === 0
        )
          observeMerge({
            repo,
            branch,
            head: pr.head,
            base: snapshot.target,
            target: pr.target,
            url: pr.url,
          });
      }
    }
    const proven = (sha: string) => merged.has(sha);
    if (pending.some((tip) => !proven(tip)))
      report(`${label}: exact tip merge evidence unavailable, skipped unverified refs`);
    if (holder) {
      if (
        holders.length !== 1 ||
        holder === snapshot.worktrees[0] ||
        holder.prunable ||
        holder.locked ||
        !local ||
        !proven(local.sha)
      ) {
        report(`${label}: worktree occupancy prevents cleanup, skipped`);
        continue;
      }
      if (!worktreeReady(holder.path, branch, local.sha)) {
        report(`${repo}: worktree ${holder.relPath} (${branch}) dirty or unverifiable, skipped`);
        continue;
      }
      plan.push({ kind: "worktree", repo, branch, sha: local.sha, path: holder.path });
    }
    if (local && proven(local.sha)) plan.push({ kind: "local", repo, branch, sha: local.sha });
    if (owned && proven(owned.sha)) plan.push({ kind: "remote", repo, branch, sha: owned.sha });
  }
  return plan;
}
