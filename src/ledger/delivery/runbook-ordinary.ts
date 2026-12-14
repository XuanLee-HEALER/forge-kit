import { join } from "node:path";
import { isOid } from "../../git/git";
import { collectPrScope, observeRangeBase, readRangeOrigin } from "../../git/git-range";
import { parseGitRemoteRepo } from "../../shared/gh-remote";
import { repoOrigin } from "../../git/remote";
import { currentTaskCheckout } from "../checkout";
import { inspectPr, requiredChecksPending } from "./pr";
import type { TaskReader } from "../queries";
import { checkReadiness, requiresProductionCi } from "../readiness/readiness";
import { hasProductionTag, runbookTask } from "./runbook-readiness";
import type { RunbookActions, RunbookAfterMergeTagAction, RunbookPrAction, TaskRepoRecord } from "../types";

export type AfterMergeTagInput = Pick<RunbookAfterMergeTagAction, "repo" | "tag">;

function repositoryResource(origin: ReturnType<typeof parseGitRemoteRepo>) {
  return origin && [origin.host, origin.owner, origin.repo].join("/");
}

export function observeOrdinaryPrs(ledger: TaskReader, ids: string[], actions: RunbookActions) {
  const attached = ids.flatMap((id) => {
    runbookTask(ledger, id);
    return ledger.getTaskRepos(id);
  });
  return actions.prs.map((pr) => {
    if (!attached.some((row) => row.repo === pr.repo))
      throw new Error("Unknown runbook repository: " + pr.repo);
    const data = inspectPr(
      join(ledger.workbenchRoot, pr.repo),
      undefined,
      String(pr.number),
      process.env,
      undefined,
      {
        bin: process.env.FORGE_GH_BIN,
        baseOid: true,
      },
    );
    if (data.state !== "OPEN" || data.baseRefName !== "main" || !isOid(data.baseRefOid))
      throw new Error("Expected open PR targeting main: " + pr.repo + "#" + pr.number);
    if (pr.pin && (pr.pin.branch !== data.headRefName || pr.pin.head !== data.headRefOid))
      throw new Error("Runbook action HEAD or branch differs from the live PR: " + pr.repo + "#" + pr.number);
    return {
      ...pr,
      pin: {
        url: String(data.url),
        head: String(data.headRefOid),
        branch: String(data.headRefName),
        base: "main",
        base_oid: String(data.baseRefOid),
      },
    };
  });
}

export function checkOrdinaryRunbookReadiness(
  ledger: TaskReader,
  ids: string[],
  actions: RunbookActions,
  deferred: AfterMergeTagInput[],
) {
  const root = ledger.workbenchRoot;
  const tasks = ids.map((id) => runbookTask(ledger, id));
  const attached = ids.flatMap((id) => ledger.getTaskRepos(id));
  const checkouts = new Map<TaskRepoRecord, ReturnType<typeof currentTaskCheckout>>();
  const selected = new Set<TaskRepoRecord>();
  function checkout(row: TaskRepoRecord) {
    const existing = checkouts.get(row);
    if (existing) return existing;
    const value = currentTaskCheckout(root, row);
    checkouts.set(row, value);
    return value;
  }
  function owner(repo: string, head: string, label: string, branch?: string) {
    const matches = attached.filter((row) => {
      if (row.repo !== repo || (branch !== undefined && branch !== row.branch)) return false;
      try {
        return checkout(row).head === head;
      } catch (error) {
        if (branch !== undefined) throw error;
        return false;
      }
    });
    if (matches.length !== 1)
      throw new Error("Runbook requires one attached checkout matching the HEAD " + head + " for " + label);
    selected.add(matches[0]);
    return matches[0];
  }
  function requireProd(row: TaskRepoRecord, tag: AfterMergeTagInput) {
    if (
      tasks.find((task) => task.task_id === row.task_id)!.endpoint !== "prod" &&
      hasProductionTag(root, [tag])
    )
      throw new Error(
        "Production tags require endpoint prod; run forge ledger retarget " +
          Bun.$.escape(row.task_id) +
          " --endpoint prod --reason <text>",
      );
  }
  const prs = actions.prs.map((pr) => {
    const pin = pr.pin!;
    const row = owner(pr.repo, pin.head, pr.repo + "#" + pr.number, pin.branch);
    const dir = checkout(row).dir;
    const origin = repositoryResource(repoOrigin(dir));
    const resource = repositoryResource(parseGitRemoteRepo(pin.url.slice(0, pin.url.lastIndexOf("/pull/"))));
    if (!origin || origin !== resource)
      throw new Error("Pull request does not match the attached origin: " + pin.url);
    const tags = deferred.filter((tag) => tag.repo === pr.repo);
    for (const tag of tags) requireProd(row, tag);
    const rangeOrigin = tags.length ? readRangeOrigin(dir) : undefined;
    if (rangeOrigin && rangeOrigin.resource !== origin)
      throw new Error("Pull request does not match the locked origin: " + pin.url);
    return { action: { ...pr, task_id: row.task_id, pin }, row, dir, origin, rangeOrigin };
  });
  const tags = actions.tags.map((tag) => {
    const row = owner(tag.repo, tag.sha, tag.repo + ":" + tag.tag);
    requireProd(row, tag);
    return { ...tag, task_id: row.task_id };
  });
  for (const tag of deferred) {
    if (!prs.some((pr) => pr.action.repo === tag.repo))
      throw new Error("An after-merge tag requires a linked open PR targeting main in " + tag.repo);
  }
  if (
    (!actions.prs.length && !actions.tags.length && !deferred.length) ||
    actions.sql_files.length ||
    actions.kubectl_commands.length
  ) {
    for (const row of attached) selected.add(row);
  }
  const repos = [...selected].map((row) => ({ task_id: row.task_id, ...checkout(row) }));
  const missing: string[] = [];
  for (const task of tasks) {
    const owned = repos.filter((repo) => repo.task_id === task.task_id);
    if (!owned.length)
      throw new Error("Runbook requires an applicable attached checkout for " + task.task_id);
    for (const repo of owned) {
      const { dir, branch, head } = repo;
      const hostedCi = prs.some(
        (pr) =>
          pr.action.task_id === task.task_id &&
          pr.action.repo === repo.repo &&
          pr.action.pin.branch === branch,
      );
      const check = checkReadiness(
        ledger,
        {
          task_id: task.task_id,
          repo: repo.repo,
          branch,
          head_sha: head,
          checkoutDir: dir,
          checkEndpoint: false,
          requireDeploymentCi: requiresProductionCi(root, task.endpoint) && !hostedCi,
        },
        false,
      );
      missing.push(...check.missing.map((message) => `${task.task_id} ${repo.repo}:${branch}: ${message}`));
    }
  }
  if (missing.length) throw new Error("Runbook readiness has missing evidence:\n- " + missing.join("\n- "));
  return {
    tasks: tasks.map((task) => ({
      id: task.task_id,
      endpoint: task.endpoint,
      depth: task.verification_depth,
    })),
    repos,
    prs,
    tags,
  };
}

function readPrRevision(dir: string, pin: NonNullable<RunbookPrAction["pin"]>) {
  const current = inspectPr(dir, pin.branch, pin.url, process.env, undefined, {
    bin: process.env.FORGE_GH_BIN,
    baseOid: true,
    revision: true,
  });
  if (
    current.url !== pin.url ||
    current.state !== "OPEN" ||
    current.headRefOid !== pin.head ||
    current.baseRefName !== pin.base ||
    current.baseRefOid !== pin.base_oid
  )
    throw new Error("Runbook PR HEAD, base or association changed during preflight: " + pin.url);
  return JSON.stringify([current.id, current.updatedAt]);
}

export function finalizeOrdinaryActions(
  actions: RunbookActions,
  deferred: AfterMergeTagInput[],
  snapshot: ReturnType<typeof checkOrdinaryRunbookReadiness>,
) {
  const confirmPrs = snapshot.prs.map(({ action: { pin }, dir }) => {
    // gh pr checks resolves the current PR. Verify that the result falls within the pinned revision.
    const revision = readPrRevision(dir, pin);
    const pending = requiredChecksPending(dir, pin.url, { allowEmptyForBranch: pin.branch });
    const confirm = () => {
      if (readPrRevision(dir, pin) !== revision)
        throw new Error("Runbook PR changed while checking required CI: " + pin.url);
    };
    confirm();
    if (pending) throw new Error("Required CI checks pending: " + pin.url);
    return confirm;
  });
  const ranges = new Map<string, Omit<RunbookAfterMergeTagAction, "tag">>();
  const after_merge_tags = deferred.map((tag) => {
    const existing = ranges.get(tag.repo);
    if (existing) return { ...existing, tag: tag.tag };
    const members = snapshot.prs.filter((pr) => pr.action.repo === tag.repo);
    const [{ dir, rangeOrigin }] = members;
    const { resource, hash } = rangeOrigin!;
    const base_oid = observeRangeBase(dir);
    const prs = members.map((pr) => {
      const {
        number,
        task_id,
        pin: { branch, head, base_oid: prBase },
      } = pr.action;
      if (pr.rangeOrigin?.hash !== hash || prBase !== base_oid)
        throw new Error("PR base or origin differs from the locked origin/main: " + pr.action.pin.url);
      return { number, task_id, branch, head, scope: collectPrScope(pr.dir, base_oid, head) };
    });
    const range = { repo: tag.repo, remote: "origin" as const, resource, origin_hash: hash, base_oid, prs };
    ranges.set(tag.repo, range);
    return { ...range, tag: tag.tag };
  });
  if (confirmPrs.length > 1 || deferred.length) {
    for (const confirm of confirmPrs) confirm();
  }
  return {
    ...actions,
    prs: snapshot.prs.map((pr) => pr.action),
    tags: snapshot.tags,
    ...(after_merge_tags.length ? { after_merge_tags } : {}),
  };
}
