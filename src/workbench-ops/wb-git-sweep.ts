import { SWEEP_MERGE_OBSERVED } from "../ledger/domain-queries/sweep-ownership";
import { appendFileSync, closeSync, existsSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { listWorkbenchRepos, runGit } from "../git/git";
import type { CloseTaskParams } from "../ledger/delivery/archive";
import type { Ledger } from "../ledger/store";
import { appendEventInTx, withImmediateTx } from "../ledger/base/transactions";
import { canonicalRepoPath, loadWorkbenchConfig } from "../workbench/config";
import { readGitRefs, readGitWorktrees } from "./wb-git-probe";

import {
  LOCAL,
  REMOTE,
  DEFAULT_KEEP_RE,
  type SweepOptions,
  type Operation,
  type Branch,
  type ObservedMerge,
  branchKey,
  ledgerScope,
  provedPushUrl,
  repoSnapshot,
  type Snapshot,
  ledgerMergedTips,
  mergedPr,
  remoteOwned,
  worktreeReady,
  planRepository,
} from "./wb-git-sweep-plan";
/** Revalidate the planned protection state and merge proof immediately before each Git mutation. */
function safeToApply(
  root: string,
  operation: Operation,
  initial: Snapshot,
  opts: SweepOptions,
  keep: RegExp,
) {
  const { repo, branch, sha, kind, path } = operation;
  const cfg = loadWorkbenchConfig(root);
  const snapshot = repoSnapshot(root, repo, cfg.guard);
  if (
    !snapshot ||
    snapshot.target !== initial.target ||
    snapshot.pushUrl !== initial.pushUrl ||
    JSON.stringify(snapshot.origin) !== JSON.stringify(initial.origin) ||
    snapshot.kept.has(branch) ||
    keep.test(branch) ||
    snapshot.openHeads.has(branch)
  )
    return false;
  const prefix = kind === "remote" ? REMOTE : LOCAL;
  const ref = prefix + branch;
  const row = readGitRefs(snapshot.path, ref)?.find(
    (row) => row.ref === ref && row.sha === sha && !row.symbolic,
  );
  if (!row || (kind === "remote" && !remoteOwned(snapshot, row, cfg.git_org))) return false;
  const merged = readGitRefs(snapshot.path, ref, snapshot.headRef);
  if (!merged) return false;
  const gitProof = merged.some((row) => row.ref === ref && row.sha === sha && !row.symbolic);
  const scope = ledgerScope(root, opts.taskIds ?? []);
  const key = branchKey(repo, branch);
  if (scope.protectedRefs.has(key) || (opts.taskIds?.length && !scope.closed.get(repo)?.has(branch)))
    return false;
  if (
    !gitProof &&
    (!scope.closed.get(repo)?.has(branch) ||
      (!ledgerMergedTips(snapshot, scope.receipts.get(key) ?? [], [sha]).has(sha) &&
        mergedPr(snapshot, branch)?.head !== sha))
  )
    return false;
  const current = readGitRefs(snapshot.path, ref)?.find((row) => row.ref === ref);
  if (!current || current.sha !== sha || current.symbolic) return false;
  const worktrees = readGitWorktrees(root, snapshot.path);
  if (!worktrees) return false;
  const holders = worktrees.filter((wt) => wt.branch === branch);
  if (kind !== "worktree") return holders.length === 0;
  const holder = holders[0];
  return (
    holders.length === 1 &&
    holder !== worktrees[0] &&
    holder.path === path &&
    !holder.locked &&
    !holder.prunable &&
    !scope.protectedWorktrees.has(holder.path) &&
    worktreeReady(holder.path, branch, sha)
  );
}

function applyOperation(root: string, snapshot: Snapshot, operation: Operation): boolean {
  const { kind, path, branch, sha } = operation;
  const ref = LOCAL + branch;
  let args: string[];
  if (kind === "worktree") args = ["worktree", "remove", "--", path!];
  else if (kind === "local") args = ["update-ref", "--no-deref", "-d", ref, sha];
  else {
    if (!snapshot.pushUrl || provedPushUrl(snapshot.path, snapshot.origin) !== snapshot.pushUrl) return false;
    args = ["push", "origin", `--force-with-lease=${ref}:${sha}`, `:${ref}`];
  }
  const log = openSync(join(root, ".workbench", "sweep-log.jsonl"), "a");
  try {
    const result = runGit(snapshot.path, args, kind === "remote" ? 60_000 : 30_000);
    appendFileSync(
      log,
      JSON.stringify({ at: new Date().toISOString(), ...operation, deleted: result.code === 0 }) + "\n",
    );
    return result.code === 0;
  } finally {
    closeSync(log);
  }
}

/** Preview or perform exact-tip branch cleanup after validating any explicit CLOSED task scope. */
export function sweepMergedBranches(workbenchRoot: string, opts: SweepOptions, report = console.log) {
  return sweep(workbenchRoot, opts, report);
}

function sweep(
  workbenchRoot: string,
  opts: SweepOptions,
  report: (message: string) => void,
  preview?: { scope: ReturnType<typeof ledgerScope>; observeMerge: (proof: ObservedMerge) => void },
) {
  const root = existsSync(workbenchRoot) ? realpathSync(workbenchRoot) : workbenchRoot;
  const scope = preview?.scope ?? ledgerScope(root, opts.taskIds ?? []);
  const cfg = loadWorkbenchConfig(root);
  const keep = new RegExp(opts.keepPattern || DEFAULT_KEEP_RE);
  const onlyRepo = opts.repo && canonicalRepoPath(root, opts.repo);
  const targets = opts.taskIds?.length
    ? [...scope.closed.keys()]
    : [...cfg.repos, ...(opts.includeUnregistered ? listWorkbenchRepos(root) : [])];
  const skippedOpenTasks = new Set<string>();
  const skippedFetchFailed: string[] = [];
  const plannedLocal: Branch[] = [];
  const plannedRemote: Branch[] = [];
  const deletedLocal: Array<Branch & { sha: string }> = [];
  const deletedRemote: Array<Branch & { sha: string }> = [];

  for (const repo of new Set(targets.map((name) => canonicalRepoPath(root, name)))) {
    if ((onlyRepo && repo !== onlyRepo) || isAbsolute(repo) || repo === ".." || repo.startsWith("../"))
      continue;
    const path = join(root, repo);
    if (!existsSync(join(path, ".git"))) continue;
    if (
      opts.fetch !== false &&
      runGit(path, ["remote", "get-url", "origin"]).code === 0 &&
      runGit(path, ["fetch", "origin", "--prune"], 60_000).code !== 0
    ) {
      skippedFetchFailed.push(repo);
      report(`${repo}: git fetch failed, skipping sweep for safety`);
      continue;
    }
    const snapshot = repoSnapshot(root, repo, cfg.guard);
    if (!snapshot) {
      report(`${repo}: worktree or open PR status unavailable, skipped`);
      continue;
    }
    const plan = planRepository(
      snapshot,
      repo,
      scope,
      opts,
      keep,
      cfg.git_org,
      report,
      skippedOpenTasks,
      preview?.observeMerge,
    );
    for (const { kind, branch, path, sha } of plan) {
      if (kind === "local") plannedLocal.push({ repo, branch });
      if (kind === "remote") plannedRemote.push({ repo, branch });
      if (!opts.apply && kind === "worktree")
        report(
          `${repo}: would remove clean worktree ${snapshot.worktrees.find((wt) => wt.path === path)?.relPath} (${branch})`,
        );
      if (!opts.apply) continue;
      const operation = { kind, repo, branch, path, sha };
      if (!safeToApply(root, operation, snapshot, opts, keep)) {
        report(`${repo}:${branch}: ${kind} protections or version could not be reverified, skipped`);
        continue;
      }
      const deleted = applyOperation(root, snapshot, operation);
      if (kind === "worktree")
        report(
          `${repo}: ${deleted ? "removed" : "failed to remove"} worktree ${snapshot.worktrees.find((wt) => wt.path === path)?.relPath} (${branch})`,
        );
      else if (!deleted) report(`${repo}:${branch}: failed to delete ${kind} ref`);
      else if (kind === "local") deletedLocal.push({ repo, branch, sha });
      else deletedRemote.push({ repo, branch, sha });
    }
    if (!opts.apply) {
      const local = plan.filter((op) => op.kind === "local");
      const remote = plan.filter((op) => op.kind === "remote");
      if (local.length || remote.length) {
        report(`${repo}: plan local=${local.length}, remote=${remote.length}`);
        for (const { branch } of local) report(`  local  ${branch}`);
        for (const { branch, sha } of remote) report(`  remote ${branch} (${sha.slice(0, 8)})`);
      }
    }
  }
  if (!opts.apply)
    report("Dry-run plan only. Pass --apply to delete; deletions are logged to .workbench/sweep-log.jsonl.");
  return {
    deletedLocal,
    deletedRemote,
    plannedLocal,
    plannedRemote,
    skippedOpenTasks: [...skippedOpenTasks],
    skippedFetchFailed,
  };
}

/** Store exact-tip observations before the closing event. The caller owns the close transaction. */
function recordSweepMerges(ledger: Ledger, taskId: string, proofs: ObservedMerge[]) {
  const attachments = ledger.getTaskRepos(taskId);
  for (const { repo, branch, head, base, target, url } of proofs) {
    if (!attachments.some((row) => row.repo === repo && row.branch === branch && row.head_sha === head))
      continue;
    appendEventInTx(ledger.db, {
      task_id: taskId,
      event_type: SWEEP_MERGE_OBSERVED,
      actor: "tool",
      repo,
      branch,
      sha: head,
      payload: {
        status: "pass",
        summary: url,
        meta: { state: "MERGED", pr_url: url, pr_head_oid: head, base_branch: base, target_oid: target },
      },
    });
  }
}

/** Preview the post-close scope without holding the writer lock during Git and PR probes. */
function prepareCloseSweep(ledger: Ledger, taskId: string) {
  try {
    const root = realpathSync(ledger.workbenchRoot);
    const scope = ledgerScope(root, [taskId], taskId);
    if (!scope.closed.size) return;
    const proofs: ObservedMerge[] = [];
    const plan = sweep(root, { apply: false, fetch: false, taskIds: [taskId] }, () => {}, {
      scope,
      observeMerge: (proof) => proofs.push(proof),
    });
    const branches = new Map<string, Branch>();
    for (const branch of [...plan.plannedLocal, ...plan.plannedRemote])
      branches.set(branchKey(branch.repo, branch.branch), branch);
    return { tip: scope.closingTip, proofs, branches: [...branches.values()] };
  } catch {
    // An unavailable preview must not affect the close.
  }
}

/** Close through the ordinary gates and keep sweep observations in the same atomic event chain. */
export function closeWithSweepHint(ledger: Ledger, params: Omit<CloseTaskParams, "archive">) {
  const taskId = params.task_id;
  const command = "forge git sweep --task " + Bun.$.escape(taskId);
  const close = () => ledger.closeTask({ ...params, archive: false }).task;
  const preview =
    params.forceIncomplete && !params.forceReason?.trim() ? undefined : prepareCloseSweep(ledger, taskId);
  if (!preview || (!preview.branches.length && !preview.proofs.length))
    return { task: close(), sweepable: { branches: [], command } };

  return withImmediateTx(ledger.db, () => {
    const pending = ledger.getTask(taskId);
    let branches: Branch[] = [];
    if (pending?.status === "OPEN" && pending.tip_hash === preview.tip) {
      try {
        if (preview.proofs.length)
          withImmediateTx(ledger.db, () => recordSweepMerges(ledger, taskId, preview.proofs));
        branches = preview.branches;
      } catch {
        // A rolled-back witness write leaves the original close path available.
      }
    }
    return { task: close(), sweepable: { branches, command } };
  });
}
