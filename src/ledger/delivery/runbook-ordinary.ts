import { join } from "node:path";
import { checkoutOriginHash } from "../../git/git-pin";
import { isOid } from "../../git/git";
import { collectPrScope, observeRangeBase, readRangeOrigin } from "../../git/git-range";
import { parseGitRemoteRepo } from "../../command-analysis/gh-remote";
import { repoOrigin } from "../../git/remote";
import { currentTaskCheckout } from "../task-checkout/checkout";
import { inspectPr, PrUnavailable, requiredChecksPending } from "../delivery-plan/pr";
import type { TaskReader } from "../task-queries/queries";
import type {
  RunbookActions,
  RunbookAfterMergeTagAction,
  RunbookPrAction,
  RunbookRecord,
  TaskRepoRecord,
  OrdinaryRunbookScope,
} from "../base/types";
import { canonicalJson } from "../base/types";
import { checkReadiness, requiresProductionCi } from "../readiness/readiness";
import { hasProductionTag, runbookTask } from "./runbook-readiness";

export type AfterMergeTagInput = Pick<RunbookAfterMergeTagAction, "repo" | "tag">;

function repositoryResource(origin: ReturnType<typeof parseGitRemoteRepo>) {
  return origin && [origin.host, origin.owner, origin.repo].join("/");
}

/** Resolve hosted PRs against their canonical attached repositories at registration. */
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

/** Check the ordinary plan against its selected, verified checkout versions and ledger evidence. */
export function checkOrdinaryRunbookReadiness(
  ledger: TaskReader,
  ids: string[],
  actions: RunbookActions,
  deferred: AfterMergeTagInput[],
  scope?: string[],
) {
  const root = ledger.workbenchRoot;
  const tasks = ids.map((id) => runbookTask(ledger, id));
  const attachments = ids.flatMap((id) => ledger.getTaskRepos(id));
  const attached = scope ? attachments.filter((row) => scope.includes(row.repo)) : attachments;
  for (const repo of scope ?? []) {
    if (!attached.some((row) => row.repo === repo))
      throw new Error("Runbook --repo is unknown or not attached to " + ids[0] + ": " + repo);
  }
  const sharedActions = actions.sql_files.length > 0 || actions.kubectl_commands.length > 0;
  const waveHint = "\nUse --repo <repo> to register separate waves for a single OPEN task.";
  const hintOnCheckoutFailure = !scope && sharedActions && new Set(attached.map(({ repo }) => repo)).size > 1;
  const checkouts = new Map<TaskRepoRecord, ReturnType<typeof currentTaskCheckout>>();
  const selected = new Set<TaskRepoRecord>();
  function checkout(row: TaskRepoRecord) {
    const existing = checkouts.get(row);
    if (existing) return existing;
    try {
      const value = currentTaskCheckout(root, row);
      checkouts.set(row, value);
      return value;
    } catch (error) {
      if (hintOnCheckoutFailure && error instanceof Error)
        throw new Error(error.message + waveHint, { cause: error });
      throw error;
    }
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
  if (scope || (!actions.prs.length && !actions.tags.length && !deferred.length) || sharedActions) {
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
          specLockScope: scope ? "attachment" : undefined,
          requireDeploymentCi: requiresProductionCi(root, task.endpoint) && !hostedCi,
        },
        false,
      );
      missing.push(...check.missing.map((message) => `${task.task_id} ${repo.repo}:${branch}: ${message}`));
    }
  }
  if (missing.length) {
    const hint = !scope && new Set(repos.map(({ repo }) => repo)).size > 1 ? waveHint : "";
    throw new Error("Runbook readiness has missing evidence:\n- " + missing.join("\n- ") + hint);
  }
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

/** Persist only stable task and checkout identity, including the effective origin digest when present. */
export function ordinaryRunbookScope(
  snapshot: ReturnType<typeof checkOrdinaryRunbookReadiness>,
): OrdinaryRunbookScope {
  const [{ endpoint, depth }] = snapshot.tasks;
  return {
    endpoint,
    depth,
    repos: snapshot.repos
      .map(({ repo, branch, head, dir }) => ({
        repo,
        branch,
        head,
        origin_hash: checkoutOriginHash(dir) ?? null,
      }))
      .sort((a, b) => a.repo.localeCompare(b.repo) || a.branch.localeCompare(b.branch)),
  };
}

/** Recheck the approved wave's scope and readiness with the pinned PR identities. */
export function checkOrdinaryRunbookScope(ledger: TaskReader, ids: string[], actions: RunbookActions) {
  const binding = actions.ordinary_scope;
  if (!binding) return;
  if (ids.length !== 1 || !binding.repos.length)
    throw new Error("Invalid ordinary runbook repository binding");
  const scope = [...new Set(binding.repos.map(({ repo }) => repo))];
  const deferred = actions.after_merge_tags ?? [];
  checkOrdinaryActionScope(scope, actions, deferred);
  const snapshot = checkOrdinaryRunbookReadiness(ledger, ids, actions, deferred, scope);
  if (canonicalJson(ordinaryRunbookScope(snapshot)) !== canonicalJson(binding))
    throw new Error("Runbook repository scope or checkout version changed: " + scope.join(", "));
  return snapshot;
}

/** Reject actions outside the wave before observing any hosted destination. */
export function checkOrdinaryActionScope(
  scope: string[],
  actions: RunbookActions,
  deferred: AfterMergeTagInput[],
) {
  for (const pr of actions.prs) {
    if (!scope.includes(pr.repo))
      throw new Error("Runbook PR outside --repo scope: " + pr.repo + "#" + pr.number);
  }
  for (const tag of [...actions.tags, ...deferred]) {
    if (!scope.includes(tag.repo))
      throw new Error("Runbook tag outside --repo scope: " + tag.repo + ":" + tag.tag);
  }
}

/** Read the hosted revision bracketing a required-checks request. */
function readPrRevision(dir: string, pin: NonNullable<RunbookPrAction["pin"]>, allowMerged: boolean) {
  let current: ReturnType<typeof inspectPr>;
  try {
    current = inspectPr(dir, pin.branch, pin.url, process.env, undefined, {
      bin: process.env.FORGE_GH_BIN,
      baseOid: true,
      revision: true,
    });
  } catch (error) {
    if (allowMerged && error instanceof PrUnavailable)
      throw new Error("Unable to verify runbook PR: " + pin.url);
    throw error;
  }
  if (
    current.url !== pin.url ||
    current.headRefOid !== pin.head ||
    current.baseRefName !== pin.base ||
    (current.state === "OPEN"
      ? current.baseRefOid !== pin.base_oid
      : !allowMerged || !isOid(current.mergeCommit?.oid))
  )
    throw new Error("Runbook PR HEAD, base or association changed during preflight: " + pin.url);
  return JSON.stringify([
    current.id,
    current.updatedAt,
    current.state,
    current.state === "MERGED" ? current.mergeCommit.oid : null,
  ]);
}

/** Recheck required CI for the pinned revision, including after that revision has merged. */
function checkOrdinaryRunbookPrs(
  snapshot: ReturnType<typeof checkOrdinaryRunbookReadiness>,
  allowMerged: boolean,
) {
  return snapshot.prs.map(({ action: { pin }, dir }) => {
    // gh pr checks resolves the current PR. Verify that the result falls within the pinned revision.
    const revision = readPrRevision(dir, pin, allowMerged);
    const pending = requiredChecksPending(dir, pin.url, { allowEmptyForBranch: pin.branch });
    const confirm = () => {
      if (readPrRevision(dir, pin, allowMerged) !== revision)
        throw new Error("Runbook PR changed while checking required CI: " + pin.url);
    };
    confirm();
    if (pending) throw new Error("Required CI checks pending: " + pin.url);
    return confirm;
  });
}

/** Check each pinned PR's required CI and capture the linked after-merge ranges. */
export function finalizeOrdinaryActions(
  actions: RunbookActions,
  deferred: AfterMergeTagInput[],
  snapshot: ReturnType<typeof checkOrdinaryRunbookReadiness>,
) {
  const confirmPrs = checkOrdinaryRunbookPrs(snapshot, false);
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

function verifyPendingOrdinaryActions(
  record: RunbookRecord,
  actions: RunbookActions,
  snapshot: ReturnType<typeof checkOrdinaryRunbookReadiness>,
) {
  const checked = finalizeOrdinaryActions(actions, actions.after_merge_tags ?? [], snapshot);
  if (canonicalJson(checked) !== record.actions_json)
    throw new Error("Runbook PR or after-merge range changed; recreate runbook " + record.runbook_id);
}

/** Recheck the hosted PR and after-merge pins of the pending explicitly scoped ordinary approval. */
export function checkPendingOrdinaryRunbook(
  ledger: TaskReader,
  record: RunbookRecord,
  actions: RunbookActions,
) {
  const scoped = checkOrdinaryRunbookScope(ledger, record.task_ids, actions);
  if (scoped) verifyPendingOrdinaryActions(record, actions, scoped);
}

/** Read the live local readiness of a native ordinary approval, including unscoped task-linked plans. */
export function checkNativeOrdinaryScope(ledger: TaskReader, record: RunbookRecord, actions: RunbookActions) {
  if (actions.ordinary_scope) return checkOrdinaryRunbookScope(ledger, record.task_ids, actions);
  if (!record.task_ids.length || Object.hasOwn(actions, "exact")) return;
  return checkOrdinaryRunbookReadiness(ledger, record.task_ids, actions, actions.after_merge_tags ?? []);
}

/** Native confirmation also rechecks the pinned PR revision and CI of unscoped task-linked plans. */
export function checkNativeOrdinaryRunbook(
  ledger: TaskReader,
  record: RunbookRecord,
  actions: RunbookActions,
) {
  const snapshot = checkNativeOrdinaryScope(ledger, record, actions);
  if (snapshot) verifyPendingOrdinaryActions(record, actions, snapshot);
}

/** Revalidate hosted evidence only for an approved, explicitly scoped wave. */
export function checkApprovedOrdinaryRunbookPrs(snapshot: ReturnType<typeof checkOrdinaryRunbookReadiness>) {
  const confirmPrs = checkOrdinaryRunbookPrs(snapshot, true);
  if (confirmPrs.length > 1) {
    for (const confirm of confirmPrs) confirm();
  }
}

/** Recheck a scoped grant for redemption, then confirm its local binding survived the remote reads. */
export function checkActiveOrdinaryRunbookScope(
  ledger: TaskReader,
  record: RunbookRecord,
  actions: RunbookActions,
) {
  const snapshot = checkOrdinaryRunbookScope(ledger, record.task_ids, actions);
  if (!snapshot?.prs.length) return;
  checkApprovedOrdinaryRunbookPrs(snapshot);
  checkOrdinaryRunbookScope(ledger, record.task_ids, actions);
  const current = ledger.getRunbook(record.runbook_id);
  if (
    current?.status !== "APPROVED" ||
    current.actions_hash !== record.actions_hash ||
    current.approved_session_id !== record.approved_session_id ||
    !(Date.parse(current.expires_at ?? "") > Date.now())
  )
    throw new Error("Runbook approval changed during verification: " + record.runbook_id);
}
