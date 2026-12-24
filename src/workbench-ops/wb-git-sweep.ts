import { appendFileSync, closeSync, existsSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isOid, listWorkbenchRepos, runGit } from "../git/git";
import { checkoutOriginUrls } from "../git/git-pin";
import { repoOrigin } from "../git/remote";
import type { CloseTaskParams } from "../ledger/delivery/archive";
import { inspectPr, originPrNumber } from "../ledger/delivery/pr";
import { Ledger } from "../ledger/store";
import { appendEventInTx, withImmediateTx } from "../ledger/transactions";
import { ledgerDbPath, type TaskRecord, type TaskRepoRecord } from "../ledger/types";
import { parseGitRemoteRepo } from "../command-analysis/gh-remote";
import { canonicalRepoPath, loadWorkbenchConfig } from "../workbench/config";
import { defaultGitRef, keptGitBranches, queryOpenPrs, readGitRefs, readGitWorktrees } from "./wb-git-probe";

const LOCAL = "refs/heads/";
const REMOTE = "refs/remotes/origin/";
const DEFAULT_KEEP_RE = "^(main|master)$";

type SweepOptions = {
  apply: boolean;
  taskIds?: string[];
  repo?: string;
  keepPattern?: string;
  fetch?: boolean;
  includeUnregistered?: boolean;
};

type Branch = { repo: string; branch: string };
type Operation = Branch & { sha: string; kind: "local" | "remote" | "worktree"; path?: string };
type GitRef = NonNullable<ReturnType<typeof readGitRefs>>[number];
type Candidate = { local?: GitRef; remote?: GitRef; merged: Set<string> };
type MergeReceipt = { head: string; base: string; target: string; url: string };
type ObservedMerge = Branch & MergeReceipt;
const SWEEP_MERGE_OBSERVED = "SWEEP_MERGE_OBSERVED";

function branchKey(repo: string, branch: string) {
  return JSON.stringify([repo, branch]);
}

/** Read the latest tool-authored merge observation for the attachment's recorded head. */
function mergeReceipt(ledger: Ledger, attachment: TaskRepoRecord): MergeReceipt | undefined {
  const { task_id, repo, branch, head_sha, attached_at } = attachment;
  if (!head_sha || !isOid(head_sha)) return;
  const event = ledger.db
    .query<{ payload_json: string }, [string, string, string, string, string]>(
      `SELECT payload_json FROM events
       WHERE task_id = ? AND canonical_repo(repo) = ? AND branch = ? AND sha = ? AND ts >= ?
         AND actor = 'tool'
         AND (event_type = '${SWEEP_MERGE_OBSERVED}' OR (
           event_type = 'EVIDENCE_CAPTURED'
           AND json_extract(payload_json, '$.kind') = 'pr'
           AND json_extract(payload_json, '$.source') = 'tool'
         ))
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(task_id, repo, branch, head_sha, attached_at);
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
function ledgerScope(root: string, taskIds: string[], closingTaskId?: string) {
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
    const managed = ledger.db
      .query<Pick<TaskRecord, "task_id" | "status">, []>(
        "SELECT task_id, status FROM tasks WHERE status IN ('OPEN','HANDED_OFF','CLOSED')",
      )
      .all();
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
function provedPushUrl(path: string, origin: ReturnType<typeof repoOrigin>): string | undefined {
  if (!origin) return;
  const urls = checkoutOriginUrls(path);
  const expected = JSON.stringify(origin);
  if (urls?.every((url) => JSON.stringify(parseGitRemoteRepo(url)) === expected)) return urls[1];
}

/** Resolve a repository's sweep protections. Incomplete Git or PR observations cannot authorize writes. */
function repoSnapshot(root: string, repo: string, guard: ReturnType<typeof loadWorkbenchConfig>["guard"]) {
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

type Snapshot = NonNullable<ReturnType<typeof repoSnapshot>>;

/** Accept a ledger receipt when its observed target commit is still on the integration ref. */
function ledgerMergedTips(snapshot: Snapshot, receipts: MergeReceipt[], tips: string[]) {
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
function mergedPr(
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

function remoteOwned(snapshot: Snapshot, row: GitRef, org?: string): boolean {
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
function worktreeReady(path: string, branch: string, sha: string): boolean {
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
function planRepository(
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
