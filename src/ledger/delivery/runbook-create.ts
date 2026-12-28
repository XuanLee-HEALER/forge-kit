import { buildPlan, type ExactPlan } from "../delivery-plan/ship-actions";
import { requireChildDelivery, requireChildShipPlan } from "../child-policy/child-delivery";
import { isOid, runGit } from "../../git/git";
import { canonicalRepoPath } from "../../workbench/config";
import type { TaskReader } from "../task-queries/queries";
import { checkExactRunbookCi, checkExactRunbookReadiness, runbookTask } from "./runbook-readiness";
import {
  checkOrdinaryActionScope,
  checkOrdinaryRunbookReadiness,
  finalizeOrdinaryActions,
  observeOrdinaryPrs,
  ordinaryRunbookScope,
  type AfterMergeTagInput,
} from "./runbook-ordinary";
import { withImmediateTx } from "../base/transactions";
import {
  canonicalJson,
  nowIso,
  sha256String,
  type LedgerReader,
  type RunbookActions,
  type RunbookPrAction,
  type RunbookRecord,
  type RunbookSqlFileAction,
  type RunbookTagAction,
} from "../base/types";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeOsPath, sha256File } from "../../shared/path";
import { tokenizeSimpleShellCommand } from "../../command-analysis/shell";

export function normalizeKubectlTokens(tokens: string[]): string[] | null {
  if (tokens.length < 2) return null;
  const first = tokens[0];
  if (first !== "kubectl" && !first.endsWith("/kubectl")) return null;
  for (const tok of tokens.slice(1)) {
    for (const part of tok.split(",")) {
      if (/^secrets?(\/|$|\.)/i.test(part.trim())) {
        return null;
      }
    }
  }
  return ["kubectl", ...tokens.slice(1)];
}

export interface RunbookCreateParams {
  runbook_id?: string;
  task_id?: string | null;
  task_ids?: string[];
  title: string;
  repos?: string[];
  actions: Partial<Omit<RunbookActions, "task_ids" | "after_merge_tags" | "ordinary_scope">>;
  after_merge_tags?: AfterMergeTagInput[];
  exact_stages?: string[];
  exact_push?: string[];
}

export function requireRunbookDelivery(
  ledger: LedgerReader,
  ids: string[],
  actions: RunbookActions & { exact?: ExactPlan },
  session?: string,
) {
  for (const id of ids) {
    if (ledger.getTask(id)?.status === "ABANDONED")
      throw new Error("Runbook cannot advance abandoned task: " + id);
  }
  if (actions.exact && ids.length === 1) requireChildShipPlan(ledger, ids[0], actions.exact, { session });
  const branches = actions.prs.map(({ repo, pin }) => ({ repo, branch: pin?.base }));
  const production = !!(
    actions.sql_files.length ||
    actions.kubectl_commands.length ||
    actions.after_merge_tags?.length ||
    actions.release_observers?.some((observer) => observer.endpoint !== "fat")
  );
  requireChildDelivery(ledger, ids, { branches, production, session, tags: actions.tags });
}

/** Register a plan atomically after checking action integrity and any linked delivery evidence. */
export function createRunbook(ledger: TaskReader, params: RunbookCreateParams): RunbookRecord {
  const title = params.title.trim();
  if (!title) throw new Error("Runbook title is required");
  const requested = [...(params.task_ids ?? []), ...(params.task_id == null ? [] : [params.task_id])].map(
    (id) => id.trim(),
  );
  if (requested.some((id) => !id)) throw new Error("Runbook --task requires a non-empty ID");
  const ids = [...new Set(requested)];
  const singleId = ids.length === 1 ? ids[0] : undefined;
  const exactRequested = params.exact_stages !== undefined || params.exact_push !== undefined;
  if (exactRequested && requested.length !== 1) throw new Error("--exact requires exactly one --task <id>");
  if (params.after_merge_tags?.length && (exactRequested || !ids.length))
    throw new Error(
      "An after-merge tag requires an ordinary runbook with a linked --task and same-repository --pr",
    );
  const canonicalRepo = (raw: string) =>
    raw.trim() && (ids.length ? canonicalRepoPath(ledger.workbenchRoot, raw.trim()) : raw.trim());

  let scope: string[] | undefined;
  if (params.repos !== undefined) {
    if (exactRequested || ids.length !== 1)
      throw new Error("Runbook --repo requires an ordinary runbook with exactly one --task <id>");
    if (!params.repos.length || params.repos.some((repo) => !repo.trim()))
      throw new Error("Runbook --repo requires a non-empty repository");
    scope = [...new Set(params.repos.map(canonicalRepo))];
    runbookTask(ledger, singleId!);
    const attached = ledger.getTaskRepos(singleId!);
    for (const repo of scope) {
      if (!attached.some((row) => row.repo === repo))
        throw new Error("Runbook --repo is unknown or not attached to " + singleId + ": " + repo);
    }
  }

  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const runbook_id =
    params.runbook_id?.trim().toLowerCase() || `rb-${mm}${dd}-${randomBytes(2).toString("hex")}`;
  if (!/^rb-[a-z0-9-]{1,32}$/.test(runbook_id)) {
    throw new Error(`Invalid runbook_id "${runbook_id}" (must match /^rb-[a-z0-9-]{1,32}$/)`);
  }

  const tags: RunbookTagAction[] = [];
  for (const raw of params.actions.tags ?? []) {
    const repo = canonicalRepo(raw.repo);
    const tag = raw.tag.trim().replace(/^refs\/tags\//, "");
    let sha = raw.sha.trim().toLowerCase();
    if (!repo || !tag || !/^[0-9a-f]{7,40}$/.test(sha)) {
      throw new Error(
        `Invalid tag action (${raw.repo}:${raw.tag}:${raw.sha}); expected <repo>:<tag>:<hex-sha>`,
      );
    }
    const repoDir = join(ledger.workbenchRoot, repo);
    if (existsSync(repoDir)) {
      const rev = runGit(repoDir, ["rev-parse", "--verify", `${sha}^{commit}`], 3000);
      if (rev.code === 0 && /^[0-9a-f]{40}$/i.test(rev.stdout.trim())) {
        sha = rev.stdout.trim().toLowerCase();
      }
    }
    const prior = tags.find((action) => action.repo === repo && action.tag === tag);
    if (ids.length && prior && (prior.sha !== sha || (prior.remote ?? "origin") !== (raw.remote ?? "origin")))
      throw new Error("Conflicting runbook tag actions for " + repo + ":" + tag);
    tags.push({ repo, tag, sha, ...(raw.remote && { remote: raw.remote }) });
  }

  const deferred: AfterMergeTagInput[] = [];
  for (const raw of params.after_merge_tags ?? []) {
    const repo = canonicalRepo(raw.repo);
    const tag = raw.tag.trim().replace(/^refs\/tags\//, "");
    if (!repo || !tag || runGit(ledger.workbenchRoot, ["check-ref-format", "refs/tags/" + tag]).code)
      throw new Error("Expected a valid repository and tag for an after-merge action");
    if (tags.some((action) => action.repo === repo && action.tag === tag))
      throw new Error("Conflicting fixed and after-merge actions for " + repo + ":" + tag);
    if (!deferred.some((action) => action.repo === repo && action.tag === tag)) deferred.push({ repo, tag });
  }

  const prs: RunbookPrAction[] = [];
  for (const raw of params.actions.prs ?? []) {
    const repo = canonicalRepo(raw.repo);
    const num = Number(raw.number);
    if (!repo || !Number.isInteger(num) || num <= 0) {
      throw new Error(`Invalid PR action (${raw.repo}:${raw.number}); expected <repo>:<positive-int>`);
    }
    if (raw.pin && !isOid(raw.pin.head)) throw new Error("Invalid pinned PR head");
    if (ids.length && !exactRequested) {
      const prior = prs.find((action) => action.repo === repo && action.number === num);
      if (prior && canonicalJson(prior.pin ?? null) !== canonicalJson(raw.pin ?? null))
        throw new Error("Conflicting runbook PR actions for " + repo + "#" + num);
      if (prior) continue;
    }
    prs.push({ repo, number: num, ...(raw.pin && { pin: raw.pin }) });
  }

  const sql_files: RunbookSqlFileAction[] = [];
  for (const raw of params.actions.sql_files ?? []) {
    const host = raw.host.trim();
    const rawSqlPath = raw.path.trim();
    if (!host) throw new Error("SQL file action requires non-empty host");
    const real = canonicalizeOsPath(ledger.workbenchRoot, rawSqlPath);
    if (!real) {
      throw new Error(`Runbook SQL file does not exist: ${rawSqlPath}`);
    }
    const hash = sha256File(real);
    if (!hash) {
      throw new Error(`Runbook SQL file is unreadable or not a regular file: ${real}`);
    }
    sql_files.push({ host, path: real, sha256: hash });
  }

  const kubectl_commands: string[] = [];
  for (const rawCmd of params.actions.kubectl_commands ?? []) {
    const toks = tokenizeSimpleShellCommand(rawCmd.trim());
    if (!toks) {
      throw new Error(
        `Invalid kubectl command in runbook (shell chaining/metacharacters forbidden): ${rawCmd}`,
      );
    }
    const norm = normalizeKubectlTokens(toks);
    if (!norm) {
      throw new Error(
        `Rejected kubectl command in runbook (must start with kubectl and never access secrets): ${rawCmd}`,
      );
    }
    kubectl_commands.push(rawCmd.trim());
  }

  if (
    tags.length === 0 &&
    deferred.length === 0 &&
    prs.length === 0 &&
    sql_files.length === 0 &&
    !params.exact_push?.length &&
    !params.exact_stages?.length &&
    kubectl_commands.length === 0
  ) {
    throw new Error("Runbook must include at least one action (--tag, --pr, --sql, or --kubectl)");
  }

  let normalized: RunbookActions = { tags, prs, sql_files, kubectl_commands };
  if (params.actions.release_observers?.length)
    normalized.release_observers = params.actions.release_observers;
  if (exactRequested) runbookTask(ledger, singleId!, normalized.tags);
  const exact = exactRequested
    ? buildPlan(ledger, singleId!, normalized, params.exact_stages ?? [], params.exact_push)
    : undefined;
  for (const action of exact?.actions ?? []) {
    if (action.kind === "pr") {
      const pr = normalized.prs.find((pr) => pr.repo === action.repo && pr.number === action.number)!;
      pr.pin = {
        url: action.url,
        head: action.head,
        branch: exact!.pins.find((p) => p.repo === pr.repo)!.branch,
        base: action.base,
        base_oid: action.baseOid,
      };
    }
  }
  const snapshot = exact ? checkExactRunbookReadiness(ledger, singleId!, normalized, exact) : undefined;
  if (snapshot && exact) checkExactRunbookCi(normalized, snapshot, exact);
  let recheckOrdinary: (() => void) | undefined;
  if (ids.length && !exact) {
    if (scope) checkOrdinaryActionScope(scope, normalized, deferred);
    const input = { ...normalized, task_ids: ids, prs: observeOrdinaryPrs(ledger, ids, normalized) };
    const observed = checkOrdinaryRunbookReadiness(ledger, ids, input, deferred, scope);
    normalized = finalizeOrdinaryActions(input, deferred, observed);
    const binding = scope && ordinaryRunbookScope(observed);
    if (binding) normalized.ordinary_scope = binding;
    recheckOrdinary = () => {
      const current = checkOrdinaryRunbookReadiness(ledger, ids, input, deferred, scope);
      if (
        canonicalJson(current) !== canonicalJson(observed) ||
        (binding && canonicalJson(ordinaryRunbookScope(current)) !== canonicalJson(binding))
      )
        throw new Error(
          "Runbook task endpoint, verification depth, origin or attached HEAD changed during preflight",
        );
    };
  }
  const actions_json = canonicalJson(exact ? { ...normalized, exact } : normalized);
  const actions_hash = sha256String(actions_json);
  const ts = nowIso();

  return withImmediateTx(ledger.db, () => {
    requireRunbookDelivery(ledger, ids, exact ? { ...normalized, exact } : normalized);
    if (
      snapshot &&
      exact &&
      canonicalJson(checkExactRunbookReadiness(ledger, singleId!, normalized, exact)) !==
        canonicalJson(snapshot)
    )
      throw new Error("Runbook task endpoint, verification depth or attached HEAD changed during preflight");
    recheckOrdinary?.();
    const existing = ledger.db.query("SELECT runbook_id FROM runbooks WHERE runbook_id = ?").get(runbook_id);
    if (existing) {
      throw new Error(`Runbook already exists: ${runbook_id}`);
    }
    ledger.db
      .query(
        `INSERT INTO runbooks (
            runbook_id, task_id, title, status, actions_json, actions_hash,
            created_at, approved_at, approved_session_id, expires_at, completed_at, revoked_at
          ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
      )
      .run(runbook_id, singleId ?? null, title, actions_json, actions_hash, ts);
    return ledger.getRunbook(runbook_id)!;
  });
}
