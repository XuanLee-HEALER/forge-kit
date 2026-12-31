import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { canonicalRepoPath } from "../../workbench/config";
import { runGit } from "../../git/git";
import { proveChildAttachment, requireFreeParentAttachment } from "../child-facts/child-attachments";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import { nowIso, type EventRecord, type LedgerReader, type TaskRepoRecord } from "../base/types";
import { assertRepoBranchFreeForOpenTask, resolveBase } from "./task-rules";

export function attachRepoInTx(
  ledger: LedgerReader,
  params: AttachRepoParams,
  initialChildProof?: ReturnType<typeof proveChildAttachment>,
): EventRecord {
  params = { ...params, repo: canonicalRepoPath(ledger.workbenchRoot, params.repo) };
  const task = ledger.getTask(params.task_id);
  if (!task) throw new Error(`Task not found: ${params.task_id}`);
  if (task.status !== "OPEN") {
    throw new Error(`Cannot attach repo to ${task.status} task: ${params.task_id}`);
  }
  assertRepoBranchFreeForOpenTask(ledger.db, params.repo, params.branch, params.task_id);
  if (!task.parent_task_id) requireFreeParentAttachment(ledger, task.task_id, params);

  const previous = ledger
    .getTaskRepos(params.task_id)
    .find((r) => r.repo === params.repo && r.branch === params.branch);
  // Keep historical hash-chain entries intact. Coalesce legacy attachment aliases on this write.
  ledger.db
    .query("DELETE FROM task_repos WHERE task_id=? AND branch=? AND canonical_repo(repo)=? AND repo<>?")
    .run(params.task_id, params.branch, params.repo, params.repo);
  const history = ledger.db
    .query(`SELECT json_extract(payload_json, '$.base_sha') AS base_sha,
    json_type(payload_json, '$.base_repair') AS repair FROM events
    WHERE task_id = ? AND canonical_repo(repo) = canonical_repo(?) AND branch = ? AND event_type = 'REPO_ATTACHED' ORDER BY seq`)
    .all(params.task_id, params.repo, params.branch) as Array<{
    base_sha: string | null;
    repair: string | null;
  }>;
  if (params.worktree && !existsSync(join(params.worktree, ".git")))
    throw new Error("Cannot verify supplied worktree: " + params.worktree);
  const checkout = resolveTaskCheckout(
    ledger.workbenchRoot,
    { ...params, worktree: params.worktree ?? previous?.worktree ?? null },
    true,
  );
  const repairIndex = history.map((row) => row.repair).lastIndexOf("object");
  const activeHistory = repairIndex < 0 ? history : history.slice(repairIndex);
  let recovered = false;
  let base = params.base_sha ?? null;
  for (const candidate of new Set(
    [...activeHistory, ...(previous ? [previous] : [])].map((row) => row.base_sha),
  )) {
    if (!candidate || !/^[a-f0-9]{7,64}$/i.test(candidate) || !existsSync(join(checkout.dir, ".git")))
      continue;
    const commit = runGit(checkout.dir, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      candidate + "^{commit}",
    ]);
    if (!commit.code) {
      base = commit.stdout.trim();
      recovered = true;
      break;
    }
  }
  if (!base && (history.length || previous))
    throw new Error("Recover the original attachment start with --base <commit-sha>");
  let parentSource: ReturnType<typeof proveChildAttachment>["parentSource"] | undefined;
  if (task.parent_task_id) {
    // Recovery preserves the original baseline, but must not hide an invalid explicit request.
    if (recovered && params.base_sha != null && params.base_sha !== base)
      proveChildAttachment(ledger, task, params, checkout.dir, params.base_sha);
    const proof = initialChildProof ?? proveChildAttachment(ledger, task, params, checkout.dir, base);
    if (params.head_sha != null && params.head_sha !== proof.head)
      throw new Error("--head does not match the child branch head " + proof.head);
    base = proof.base;
    parentSource = proof.parentSource;
    params = { ...params, head_sha: proof.head };
  }
  const worktree = checkout.registered
    ? realpathSync(checkout.dir)
    : params.worktree
      ? realpathSync(params.worktree)
      : null;
  if (!base && existsSync(join(checkout.dir, ".git"))) {
    const start = runGit(checkout.dir, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      "refs/heads/" + params.branch + "^{commit}",
    ]);
    if (!start.code) base = start.stdout.trim();
  }
  const ts = nowIso();
  ledger.db
    .query(
      `INSERT INTO task_repos (repo, branch, worktree, task_id, base_sha, head_sha, attached_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo, branch, task_id) DO UPDATE SET
         worktree = COALESCE(excluded.worktree, task_repos.worktree),
         base_sha = COALESCE(excluded.base_sha, task_repos.base_sha),
         head_sha = COALESCE(excluded.head_sha, task_repos.head_sha)`,
    )
    .run(
      params.repo,
      params.branch,
      worktree ?? previous?.worktree ?? null,
      params.task_id,
      base,
      params.head_sha ?? previous?.head_sha ?? null,
      previous?.attached_at ?? ts,
    );

  return appendEventInTx(ledger.db, {
    task_id: params.task_id,
    event_type: "REPO_ATTACHED",
    actor: params.actor ?? "agent",
    session_id: params.session_id,
    repo: params.repo,
    branch: params.branch,
    sha: params.head_sha ?? base,
    ts,
    payload: {
      worktree,
      base_sha: base,
      ...(!recovered && params.base_sha && (history.length || previous)
        ? {
            base_repair: { supersedes: previous?.base_sha ?? activeHistory.at(-1)?.base_sha ?? null },
          }
        : {}),
      head_sha: params.head_sha ?? null,
      ...(!history.length && parentSource !== undefined && { parent_source: parentSource }),
    },
  });
}

export interface AttachRepoParams {
  task_id: string;
  repo: string;
  branch: string;
  worktree?: string | null;
  base_sha?: string | null;
  head_sha?: string | null;
  actor?: string;
  session_id?: string | null;
}

export function attachRepo(ledger: LedgerReader, params: AttachRepoParams): EventRecord {
  return withImmediateTx(ledger.db, () =>
    attachRepoInTx(ledger, {
      ...params,
      base_sha: resolveBase(
        ledger.workbenchRoot,
        params.repo,
        params.branch,
        params.worktree,
        params.base_sha,
      ),
    }),
  );
}

export interface DetachRepoParams {
  task_id: string;
  repo: string;
  branch: string;
  reason?: string;
  actor?: string;
  session_id?: string | null;
}

export function detachRepo(ledger: LedgerReader, params: DetachRepoParams): EventRecord {
  return withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(params.task_id);
    if (!task) throw new Error(`Task not found: ${params.task_id}`);
    if (task.status !== "OPEN") {
      throw new Error(`Cannot detach repo on ${task.status} task: ${params.task_id}`);
    }
    const existing = ledger.db
      .query(
        "SELECT * FROM task_repos WHERE task_id = ? AND canonical_repo(repo) = canonical_repo(?) AND branch = ?",
      )
      .get(params.task_id, params.repo, params.branch) as TaskRepoRecord | null;
    if (!existing) {
      throw new Error(`Branch ${params.repo}:${params.branch} is not attached to task ${params.task_id}`);
    }
    ledger.db
      .query(
        "DELETE FROM task_repos WHERE task_id = ? AND canonical_repo(repo) = canonical_repo(?) AND branch = ?",
      )
      .run(params.task_id, params.repo, params.branch);
    return appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "REPO_DETACHED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      repo: canonicalRepoPath(ledger.workbenchRoot, existing.repo),
      branch: params.branch,
      sha: existing.head_sha ?? existing.base_sha ?? null,
      payload: {
        reason: params.reason ?? "",
        prev_head_sha: existing.head_sha ?? null,
        worktree: existing.worktree ?? null,
      },
    });
  });
}
