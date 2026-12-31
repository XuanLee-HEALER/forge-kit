import { readCommitRevision, resolvedCommitOid } from "../../git/commit-revision";
import { isOid, runProcess, withGitReadScope } from "../../git/git";
import { getCanonicalGitCommonDir } from "../../git/git-cmd";
import { installedInstance } from "../../workflow/workflow-config";
import { canonicalRepoPath } from "../../workbench/config";
import { planEvidence } from "./absorb-evidence";
import { attachmentGeneration, type ClosedEvidence } from "../absorb-facts/absorb-evidence-bindings";
import { childClosure, parentSession } from "../child-facts/children";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { sameRepository } from "../child-facts/child-attachments";
import { reviewAncestry } from "../review-facts/review-range";
import { lifecycleSession } from "../base/session";
import { scanLockedTests } from "../spec/locked-tests";
import { getSpecState } from "../spec/spec-state";
import { withSpecReadScope } from "../spec/spec-read-scope";
import type { TaskQueryReader } from "../base/read-queries";
import type { AttachRepoParams } from "../task-lifecycle/task-attachments";

import { appendEventInTx, withImmediateTx } from "../base/transactions";
import type { EventRecord, TaskRepoRecord } from "../base/types";

type AbsorbLedger = TaskQueryReader & {
  verify(task_id: string): { ok: boolean };
  attachRepo(params: AttachRepoParams): EventRecord;
};

interface Options {
  child: string;
  discard?: boolean;
  reason?: string;
  repo?: string[];
}

interface Receipt {
  new_mount_locks?: ReturnType<typeof scanLockedTests>;
  parent_id: string;
  child_id: string;
  close_seq: number;
  close_hash: string;
  repos: string[];
  results: ReturnType<typeof planRepo>["result"][];
  freeze_seq: number | null;
  reason?: string;
}

/** Resolve a named branch or pinned commit without accepting a revision expression as a stored SHA. */
function commit(dir: string, ref: string) {
  if (!ref.startsWith("refs/heads/") && !/^[0-9a-f]{7,64}$/i.test(ref))
    throw new Error("Invalid commit: " + ref);
  const sha = resolvedCommitOid(readCommitRevision(dir, ref));
  if (!sha) throw new Error("Cannot verify commit " + ref);
  return sha;
}

/**
 * A receipt can already have advanced the binding through a merge. Recover the
 * last witnessed point before the child arrived, without crossing a detach or prior absorption.
 * The live tip must still contain the latest recorded progress, checked separately by the caller.
 */
function priorProgress(
  ledger: AbsorbLedger,
  parent: TaskRepoRecord,
  recorded: string,
  child: string,
  ancestor: ReturnType<typeof reviewAncestry>,
): string {
  if (!ancestor(child, recorded)) return recorded;
  const generation = attachmentGeneration(ledger, parent);
  if (generation === null) throw new Error("Missing attachment history for " + parent.repo);
  const history = ledger.db
    .query<
      Pick<EventRecord, "event_type" | "repo" | "branch" | "sha" | "payload_json">,
      [string, number, string, string]
    >(
      `SELECT event_type,repo,branch,sha,payload_json FROM events WHERE task_id=? AND seq>=?
      AND (event_type='CHILD_ABSORBED' OR (canonical_repo(repo)=? AND branch=? AND (
        event_type IN ('REPO_ATTACHED','COMMIT_RECORDED') OR
        (event_type='EVIDENCE_CAPTURED' AND json_type(payload_json, '$.head_advance')='object')
      ))) ORDER BY seq DESC`,
    )
    .iterate(parent.task_id, generation, parent.repo, parent.branch);
  for (const event of history) {
    if (event.event_type === "CHILD_ABSORBED") {
      const prior = (JSON.parse(event.payload_json) as Receipt).results.find(
        (r) => r.repo === parent.repo && r.branch === parent.branch,
      );
      if (!prior) continue;
      if (!ancestor(prior.new_head, recorded))
        throw new Error("Parent history diverged from prior absorption in " + parent.repo);
      return prior.new_head;
    }
    if (event.event_type !== "REPO_ATTACHED") {
      const payload = JSON.parse(event.payload_json);
      // Older commit events predate the writer marker and retain their original meaning.
      if (event.event_type !== "COMMIT_RECORDED" || Object.hasOwn(payload, "head_advance")) {
        const advance = payload.head_advance;
        if (
          !advance ||
          advance.repo !== event.repo ||
          advance.branch !== event.branch ||
          advance.sha !== event.sha
        )
          continue;
      }
    }
    if (event.sha && isOid(event.sha) && ancestor(event.sha, recorded) && !ancestor(child, event.sha))
      return event.sha;
  }
  return parent.base_sha!;
}

/** Prove the closed tip and previous parent progress independently before planning any writes. */
function planRepo(
  ledger: AbsorbLedger,
  id: string,
  repo: string,
  close: EventRecord,
  rows: ClosedEvidence["closed_repos"],
  parents: TaskRepoRecord[],
) {
  const sources = rows.filter((r) => r.repo === repo);
  const targets = parents.filter((r) => r.repo === repo);
  if (sources.length !== 1 || targets.length > 1)
    throw new Error("Expected one unambiguous branch for " + repo);
  const child = sources[0];
  const current = ledger
    .getTaskRepos(close.task_id)
    .find((r) => r.repo === repo && r.branch === child.branch);
  if (
    !current ||
    child.task_id !== close.task_id ||
    current.base_sha !== child.base_sha ||
    current.attached_at !== child.attached_at ||
    child.attachment_seq !== attachmentGeneration(ledger, child, close.seq) ||
    !child.head_sha ||
    !child.base_sha
  ) {
    throw new Error("Invalid child closure binding for " + repo);
  }
  const existing = targets[0];
  const parent = existing ?? { ...child, task_id: id, head_sha: child.base_sha };
  const { dir } = resolveTaskCheckout(ledger.workbenchRoot, parent);
  const common = getCanonicalGitCommonDir(dir);
  if (!common || !parent.base_sha) throw new Error("Missing parent repository or baseline for " + repo);
  // Policy and evidence keys use repository paths. Never promote an alias to a new binding.
  const alias = [...parents, ...rows].find(
    (row) => row.repo !== repo && sameRepository(ledger, repo, common, row.repo),
  );
  if (alias)
    throw new Error(
      "Ambiguous repository alias: " +
        repo +
        " shares Git history with " +
        alias.repo +
        ". Use one repository ID and --worktree for linked checkouts.",
    );
  const head = () => commit(dir, "refs/heads/" + parent.branch);
  const live = head();
  const childHead = commit(dir, child.head_sha);
  const newHead = existing ? live : childHead;
  const recorded = commit(dir, parent.head_sha ?? parent.base_sha);
  const childBase = commit(dir, child.base_sha);
  const ancestor = reviewAncestry(dir);
  const old = existing ? priorProgress(ledger, parent, recorded, childHead, ancestor) : recorded;
  if (
    !ancestor(commit(dir, parent.base_sha), old) ||
    !ancestor(old, recorded) ||
    !ancestor(recorded, newHead)
  )
    throw new Error("Parent history diverged in " + repo + " from " + recorded);
  if (!ancestor(childBase, childHead) || !ancestor(childHead, newHead))
    throw new Error("Child head " + childHead + " is not merged into " + repo + ":" + parent.branch);
  const reviewPolicy = () => JSON.stringify(installedInstance(ledger.workbenchRoot)?.review?.value);
  const expectedReview = reviewPolicy();
  const evidence = planEvidence(ledger, { ...parent, head_sha: old }, child, close, newHead, dir, !!existing);
  const result = {
    repo,
    branch: parent.branch,
    base_sha: parent.base_sha,
    old_head: old,
    new_head: newHead,
    child_base: childBase,
    child_head: childHead,
    child_branch: child.branch,
    is_new: !existing,
    ...evidence.proof,
  };
  return {
    result,
    apply() {
      if (existing) {
        const update = ledger.db
          .query("UPDATE task_repos SET head_sha=? WHERE task_id=? AND canonical_repo(repo)=? AND branch=?")
          .run(newHead, id, repo, parent.branch);
        if (update.changes !== 1) throw new Error("Parent mount changed: " + repo);
      } else {
        const event = ledger.attachRepo({
          task_id: id,
          repo,
          branch: child.branch,
          base_sha: child.base_sha,
          head_sha: newHead,
          worktree: child.worktree,
          session_id: lifecycleSession(),
        });
        if (JSON.parse(event.payload_json).base_sha !== child.base_sha)
          throw new Error("Prior attachment baseline conflicts with child in " + repo);
        result.parent_attachment_seq = event.seq;
      }
    },
    recheck() {
      evidence.recheck();
      if (reviewPolicy() !== expectedReview) throw new Error("Review policy changed during absorb: " + repo);
      if (common !== getCanonicalGitCommonDir(dir) || live !== head())
        throw new Error("Git target changed during absorb: " + repo);
    },
  };
}

/** Replay only dispositions bound to this exact child closure, including zero-repo forced closes. */
function previous(ledger: AbsorbLedger, id: string, close: EventRecord) {
  return ledger.db
    .query<{ payload_json: string }, [string, string, number, string]>(
      `SELECT payload_json FROM events WHERE task_id=? AND event_type IN ('CHILD_ABSORBED','CHILD_DISCARDED')
       AND json_extract(payload_json,'$.child_id')=? AND json_extract(payload_json,'$.close_seq')=?
       AND json_extract(payload_json,'$.close_hash')=? ORDER BY seq`,
    )
    .all(id, close.task_id, close.seq, close.entry_hash)
    .map((row) => JSON.parse(row.payload_json) as Receipt);
}

/** Resolve a request against one consistent ledger snapshot. A racing writer must reselect before commit. */
function selection(ledger: AbsorbLedger, id: string, options: Options) {
  const parent = ledger.getTask(id);
  const child = ledger.getTask(options.child);
  const session = lifecycleSession();
  if (parent?.status !== "OPEN" || parent.parent_task_id)
    throw new Error("Expected OPEN parent (resume first): " + id);
  if (!session || session !== parentSession(ledger, id)) throw new Error("Expected parent session for " + id);
  if (child?.parent_task_id !== id || child.status !== "CLOSED")
    throw new Error("Expected direct CLOSED child of " + id + ": " + options.child);
  const close = childClosure(ledger, child.task_id);
  if (!close) throw new Error("Missing child closure: " + child.task_id);
  const snapshot = JSON.parse(close.payload_json) as Partial<ClosedEvidence> & { force_incomplete?: boolean };
  const reason = options.reason?.trim();
  if (options.discard ? !reason || options.repo?.length : options.reason !== undefined)
    throw new Error("Use --discard with a nonblank --reason and without --repo");
  const prior = previous(ledger, id, close);
  const discarded = prior.find((r) => r.reason);
  const accepted = prior.filter((r) => !r.reason);
  const done = new Set(accepted.flatMap((r) => r.repos));
  const all = new Set((snapshot.closed_repos ?? ledger.getTaskRepos(child.task_id)).map((r) => r.repo));
  const pending = [...all].filter((repo) => !done.has(repo) && !discarded?.repos.includes(repo));
  const explicit = options.repo?.map((r) => {
    if (!r.trim()) throw new Error("Expected a nonempty --repo");
    return canonicalRepoPath(ledger.workbenchRoot, r);
  });
  const selected = [...new Set(explicit ?? pending)].sort();
  for (const repo of selected) {
    if (!all.has(repo)) throw new Error("Unknown child repository: " + repo);
    if (discarded?.repos.includes(repo)) throw new Error("Already discarded: " + repo);
  }
  const repos = selected.filter((repo) => !done.has(repo));
  const priorResults = accepted
    .flatMap((r) => r.results)
    .filter((r) => !explicit || selected.includes(r.repo));
  let retry: Receipt | undefined;
  if (options.discard) {
    if (discarded) {
      if (discarded.reason !== reason) throw new Error("Conflicting discard reason for " + child.task_id);
      retry = discarded;
    } else if (!repos.length && all.size)
      throw new Error("All repositories already absorbed: " + [...all].join(", "));
  } else {
    if (
      snapshot.force_incomplete ||
      !snapshot.closed_repos ||
      child.open_blockers ||
      ledger.getTaskBlockers(child.task_id).some((b) => b.status === "OPEN")
    )
      throw new Error(
        "Cannot absorb forced or blocked child " + child.task_id + "; discard or reopen and complete it",
      );
    if (!repos.length) {
      if (!priorResults.length)
        throw new Error("No repositories to absorb; discarded: " + (discarded?.repos.join(", ") ?? "none"));
      retry = { ...accepted.at(-1)!, repos: priorResults.map((r) => r.repo), results: priorResults };
    }
  }
  return {
    retry,
    close,
    session,
    reason,
    repos,
    rows: snapshot.closed_repos ?? [],
    priorResults: explicit ? priorResults : [],
    parents: ledger.getTaskRepos(id),
    parentTip: parent.tip_hash,
    childTip: child.tip_hash,
    spec: getSpecState(ledger, id, { metadataOnly: true }),
  };
}

/** Commit one immutable disposition for the pending subset. Git is read offline and never merged here. */
export function absorb(ledger: AbsorbLedger, id: string, options: Options) {
  if (!id) throw new Error("Expected parent ID");
  const select = () => selection(ledger, id, options);
  return withGitReadScope(
    {
      prepare: (_dir, _args, invocation) => invocation,
      run: (_dir, _args, { argv, env }, timeoutMs) => runProcess(argv, { env, timeoutMs }),
    },
    () => {
      const { initial, plans } = ledger.db
        .transaction(() =>
          withSpecReadScope(() => {
            const initial = select();
            const { retry, close, reason, repos, rows, parents } = initial;
            if (!retry && !ledger.verify(close.task_id).ok)
              throw new Error("Invalid child event chain: " + close.task_id);
            const plans =
              retry || reason ? [] : repos.map((repo) => planRepo(ledger, id, repo, close, rows, parents));
            return { initial, plans };
          }),
        )
        .deferred();
      if (initial.retry) return { ...initial.retry, reused: true };
      const { close, session, reason, repos, parents, spec } = initial;
      return withImmediateTx(ledger.db, () => {
        const current = select();
        if (current.retry) return { ...current.retry, reused: true };
        if (
          current.parentTip !== initial.parentTip ||
          current.childTip !== initial.childTip ||
          JSON.stringify(current.parents) !== JSON.stringify(parents)
        )
          throw new Error("Ledger changed during absorb; check pending repositories and retry");
        for (const plan of plans) plan.apply();
        // A parent's globs begin covering a new repository at the accepted commit.
        // Only committed tests are eligible. Never re-snapshot an existing repository.
        const mounts = plans.filter((p) => p.result.is_new);
        const locks =
          mounts.length && spec.locked_test_globs.length
            ? scanLockedTests(ledger, id, spec.locked_test_globs, {
                newMounts: new Set(mounts.map((p) => p.result.repo)),
              })
            : undefined;
        if (
          locks &&
          (locks.drift.length ||
            mounts.some(({ result }) => !locks.revisions[result.repo]?.includes(result.child_head)) ||
            Object.keys(locks.files).some(
              (key) =>
                !locks.tracked[key] ||
                (Object.hasOwn(spec.locked_test_files, key) &&
                  spec.locked_test_files[key] !== locks.files[key]),
            ))
        )
          throw new Error(
            "New repository tests differ from the closed revision or an existing lock: " +
              mounts.map((p) => p.result.repo).join(", "),
          );
        const payload: Receipt = {
          parent_id: id,
          child_id: close.task_id,
          close_seq: close.seq,
          close_hash: close.entry_hash,
          freeze_seq: spec.freeze_seq,
          ...(locks && { new_mount_locks: locks }),
          repos,
          results: plans.map((plan) => plan.result),
          ...(reason ? { reason } : {}),
        };
        appendEventInTx(ledger.db, {
          task_id: id,
          event_type: reason ? "CHILD_DISCARDED" : "CHILD_ABSORBED",
          actor: "agent",
          session_id: session,
          payload: { ...payload },
        });
        for (const plan of plans) plan.recheck();
        const results = [...initial.priorResults, ...payload.results];
        return {
          ...payload,
          ...(initial.priorResults.length ? { repos: results.map((r) => r.repo), results } : {}),
          reused: false,
        };
      });
    },
  );
}
