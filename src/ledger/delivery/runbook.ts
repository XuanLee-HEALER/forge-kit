import { buildPlan, type ExactPlan } from "./ship-actions";
import { requireChildDelivery, requireChildShipPlan } from "../absorb/child-delivery";
import {
  checkedActions,
  requireActionReceipts,
  detail,
  inspect,
  observe,
  type ReleaseLedger,
} from "./release-inspection";
import { isOid, runGit, withinProcessDeadline } from "../../git/git";
import { canonicalRepoPath } from "../../workbench/config";
import type { TaskReader } from "../queries";
import {
  checkExactRunbookCi,
  checkExactRunbookReadiness,
  hasProductionTag,
  runbookTask,
} from "./runbook-readiness";
import {
  checkActiveOrdinaryRunbookScope,
  checkApprovedOrdinaryRunbookPrs,
  checkOrdinaryActionScope,
  checkOrdinaryRunbookReadiness,
  checkOrdinaryRunbookScope,
  finalizeOrdinaryActions,
  observeOrdinaryPrs,
  ordinaryRunbookScope,
  type AfterMergeTagInput,
} from "./runbook-ordinary";
import { withImmediateTx } from "../transactions";
import {
  canonicalJson,
  nowIso,
  sha256String,
  type LedgerReader,
  type RunbookActions,
  type RunbookPrAction,
  type RunbookRecord,
  type RunbookSqlFileAction,
  type RunbookStatus,
  type RunbookTagAction,
} from "../types";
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

function requireRunbookDelivery(
  ledger: LedgerReader,
  ids: string[],
  actions: RunbookActions & { exact?: ExactPlan },
  session?: string,
) {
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

type RunbookRow = Omit<RunbookRecord, "task_ids">;

function readRunbook(row: RunbookRow): RunbookRecord {
  let task_ids = row.task_id ? [row.task_id] : [];
  try {
    const actions = JSON.parse(row.actions_json) as RunbookActions;
    if (Array.isArray(actions.task_ids) && actions.task_ids.every((id) => typeof id === "string" && !!id))
      task_ids = actions.task_ids;
  } catch {
    // Authorization paths separately validate action integrity and shape.
  }
  return { ...row, task_ids };
}

export function getRunbook(ledger: LedgerReader, runbook_id: string): RunbookRecord | null {
  const row = ledger.db
    .query<RunbookRow, [string]>("SELECT * FROM runbooks WHERE runbook_id = ?")
    .get(runbook_id.trim().toLowerCase());
  return row && readRunbook(row);
}

export function listRunbooks(ledger: LedgerReader, status?: RunbookStatus): RunbookRecord[] {
  if (status) {
    return ledger.db
      .query<RunbookRow, [RunbookStatus]>(
        "SELECT * FROM runbooks WHERE status = ? ORDER BY created_at DESC LIMIT 50",
      )
      .all(status)
      .map(readRunbook);
  }
  return ledger.db
    .query<RunbookRow, []>("SELECT * FROM runbooks ORDER BY created_at DESC LIMIT 50")
    .all()
    .map(readRunbook);
}

/** Bind the pending plan to the caller's human approval after checking its live evidence. */
export function approveRunbookFromUserPrompt(
  ledger: ReleaseLedger,
  params: {
    runbook_id: string;
    session_id: string;
    ttl_minutes?: number;
  },
  deadline = Date.now() + 4500,
): { record: RunbookRecord; actions: RunbookActions; releaseId?: string } {
  return withinProcessDeadline(deadline, () => {
    const id = params.runbook_id.trim().toLowerCase();
    const sessionId = params.session_id.trim();
    if (!sessionId) throw new Error("Cannot approve runbook without valid session_id");

    const ttlMin = Math.min(120, Math.max(5, params.ttl_minutes ?? 30));

    const linked = () =>
      ledger.db
        .query<{ release_id: string }, [string]>("SELECT release_id FROM releases WHERE runbook_id=?")
        .get(id)?.release_id;
    const releaseId = linked();
    const pending = ledger.getRunbook(id);
    if (pending?.status !== "PENDING") throw new Error("Runbook is not PENDING: " + id);
    const observations = releaseId ? observe(ledger, detail(ledger, releaseId), deadline) : null;
    if (sha256String(pending.actions_json) !== pending.actions_hash)
      throw new Error(`Runbook ${id} integrity check failed (actions_hash mismatch)`);
    const pendingActions = JSON.parse(pending.actions_json) as RunbookActions;
    const scoped = checkOrdinaryRunbookScope(ledger, pending.task_ids, pendingActions);
    if (scoped) {
      const checked = finalizeOrdinaryActions(pendingActions, pendingActions.after_merge_tags ?? [], scoped);
      if (canonicalJson(checked) !== pending.actions_json)
        throw new Error("Runbook PR or after-merge range changed; recreate runbook " + id);
    }

    return withImmediateTx(ledger.db, () => {
      const rb = ledger.getRunbook(id);
      if (!rb) throw new Error(`Runbook not found: ${id}`);
      if (rb.status !== "PENDING") {
        throw new Error(`Runbook ${id} is ${rb.status} and cannot be approved`);
      }
      if (sha256String(rb.actions_json) !== rb.actions_hash) {
        throw new Error(`Runbook ${id} integrity check failed (actions_hash mismatch)`);
      }
      if (linked() !== releaseId || rb.actions_hash !== pending.actions_hash)
        throw new Error("Runbook binding changed");
      if (releaseId && observations) {
        const release = detail(ledger, releaseId);
        if (release.status !== "VERIFIED" || release.runbook_id !== id)
          throw new Error("Release is not VERIFIED");
        const checked = inspect(ledger, releaseId, observations, deadline);
        if (!checked.ok) throw new Error(checked.errors.join("\n"));
        checkedActions(checked, rb);
      }
      const actions = JSON.parse(rb.actions_json) as RunbookActions;
      const taskIds = releaseId ? detail(ledger, releaseId).items.map((item) => item.task_id) : rb.task_ids;
      requireRunbookDelivery(ledger, taskIds, actions, sessionId);
      checkOrdinaryRunbookScope(ledger, taskIds, actions);
      for (const sf of actions.sql_files ?? []) {
        const diskHash = sha256File(sf.path);
        if (!diskHash || diskHash !== sf.sha256) {
          throw new Error(
            `Runbook ${id} SQL file changed on disk since creation (${sf.path}); recreate runbook before approving`,
          );
        }
      }

      const nowMs = Date.now();
      if (nowMs >= deadline) throw new Error("Runbook approval verification timed out");
      const approvedAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ttlMin * 60_000).toISOString();
      ledger.db
        .query(
          `UPDATE runbooks
             SET status = 'APPROVED', approved_at = ?, approved_session_id = ?, expires_at = ?
             WHERE runbook_id = ?`,
        )
        .run(approvedAt, sessionId, expiresAt, id);

      ledger.db
        .query("UPDATE releases SET status='APPROVED', updated_at=? WHERE runbook_id=? AND status='VERIFIED'")
        .run(approvedAt, id);
      return { record: ledger.getRunbook(id)!, actions, releaseId };
    });
  });
}

export type TagPushTarget = { repo: string; tag: string; commit: string; originHash: string };

function matchesTagPush(
  ledger: LedgerReader,
  actions: RunbookActions & { exact?: ExactPlan },
  target: TagPushTarget,
) {
  if (
    !actions.tags?.some(
      (action) =>
        (action.remote ?? "origin") === "origin" &&
        canonicalRepoPath(ledger.workbenchRoot, action.repo) === target.repo &&
        action.tag.replace(/^refs\/tags\//, "") === target.tag &&
        action.sha === target.commit,
    )
  )
    return false;
  if (actions.ordinary_scope)
    return actions.ordinary_scope.repos.some(
      ({ repo, head, origin_hash }) =>
        repo === target.repo && head === target.commit && origin_hash === target.originHash,
    );
  if (!Object.hasOwn(actions, "exact")) return true;
  const plan = actions.exact;
  return (
    !!plan?.actions.some(
      (action) =>
        action.kind === "tag" &&
        action.repo === target.repo &&
        action.tag === target.tag &&
        action.head === target.commit,
    ) &&
    plan.pins.some(
      (pin) => pin.repo === target.repo && pin.head === target.commit && pin.originHash === target.originHash,
    )
  );
}

/** Return usable session approvals, ignoring grants whose scoped versions or readiness have drifted. */
export function listActiveApprovedRunbooks(
  ledger: TaskReader,
  session_id: string,
  tagPush?: TagPushTarget,
): Array<{ record: RunbookRecord; actions: RunbookActions }> {
  const sid = session_id.trim();
  if (!sid) return [];
  const now = nowIso();
  const rows = ledger.db
    .query(
      `SELECT * FROM runbooks
         WHERE status = 'APPROVED' AND approved_session_id = ? AND expires_at > ?
         ORDER BY approved_at DESC`,
    )
    .all(sid, now) as RunbookRow[];
  const out: Array<{ record: RunbookRecord; actions: RunbookActions }> = [];
  const hasExactBindings = !!ledger.db
    .query("SELECT 1 FROM sqlite_master WHERE name='exact_ship_envelopes'")
    .get();
  for (const r of rows) {
    if (sha256String(r.actions_json) !== r.actions_hash) continue;
    // The exact executor owns this authorization. It cannot be used as a
    // generic grant by shell hooks or an unrelated database session.
    if (
      hasExactBindings &&
      ledger.db.query("SELECT 1 FROM exact_ship_envelopes WHERE runbook_id=?").get(r.runbook_id)
    )
      continue;
    try {
      const actions = JSON.parse(r.actions_json) as RunbookActions & { exact?: ExactPlan };
      if (
        tagPush
          ? !(Date.parse(r.expires_at ?? "") > Date.parse(now)) || !matchesTagPush(ledger, actions, tagPush)
          : Object.hasOwn(actions, "exact")
      )
        continue;
      const record = readRunbook(r);
      const releaseId = ledger.db
        .query<{ release_id: string }, [string]>("SELECT release_id FROM releases WHERE runbook_id=?")
        .get(r.runbook_id)?.release_id;
      requireRunbookDelivery(
        ledger,
        releaseId ? detail(ledger, releaseId).items.map((item) => item.task_id) : record.task_ids,
        actions,
        sid,
      );
      if (actions.ordinary_scope) {
        if (tagPush) checkActiveOrdinaryRunbookScope(ledger, record, actions);
        else checkOrdinaryRunbookScope(ledger, record.task_ids, actions);
        if (Date.parse(r.expires_at ?? "") <= Date.now()) continue;
      }
      out.push({ record, actions });
    } catch {
      // Ignore malformed
    }
  }
  return out;
}

/** Settle the applicable approved plan without changing the task or its attachments. */
export function completeRunbook(ledger: ReleaseLedger, runbook_id: string): RunbookRecord {
  const id = runbook_id.trim().toLowerCase();
  const approved = ledger.getRunbook(id);
  let verifiedHash: string | undefined;
  // Observe hosted state before taking the writer lock. The transaction rechecks the local binding.
  if (approved?.status === "APPROVED" && sha256String(approved.actions_json) === approved.actions_hash) {
    const actions = JSON.parse(approved.actions_json) as RunbookActions;
    if (actions.ordinary_scope) {
      const snapshot = checkOrdinaryRunbookScope(ledger, approved.task_ids, actions);
      if (snapshot) checkApprovedOrdinaryRunbookPrs(snapshot);
      verifiedHash = approved.actions_hash;
    }
  }
  return withImmediateTx(ledger.db, () => {
    const rb = ledger.getRunbook(id);
    if (!rb) throw new Error(`Runbook not found: ${id}`);
    if (rb.status === "COMPLETED") return rb;
    const envelope = ledger.db
      .query<{ envelope_id: string }, [string]>(
        "SELECT envelope_id FROM exact_ship_envelopes WHERE runbook_id=?",
      )
      .get(id);
    if (envelope)
      throw new Error(
        "Fast-track runbooks complete through verified action receipts. Use forge ship run --envelope " +
          envelope.envelope_id,
      );
    if (rb.status === "REVOKED") {
      throw new Error(`Cannot complete REVOKED runbook: ${id}`);
    }
    if (sha256String(rb.actions_json) !== rb.actions_hash)
      throw new Error(`Runbook ${id} integrity check failed (actions_hash mismatch)`);
    const actions = JSON.parse(rb.actions_json) as RunbookActions;
    if (Object.hasOwn(actions, "exact"))
      throw new Error(
        "Prepare and approve a fast-track envelope for this exact runbook before executing its actions.",
      );
    if (rb.status !== "APPROVED" && actions.ordinary_scope)
      throw new Error("Scoped runbook requires human approval before completion: " + id);
    if (actions.ordinary_scope && rb.actions_hash !== verifiedHash)
      throw new Error("Runbook approval changed during completion: " + id);
    checkOrdinaryRunbookScope(ledger, rb.task_ids, actions);
    if (rb.status !== "APPROVED" && actions.after_merge_tags?.length)
      throw new Error("After-merge tag runbook requires human approval before completion: " + id);
    if (
      rb.task_ids.length &&
      rb.status !== "APPROVED" &&
      hasProductionTag(ledger.workbenchRoot, actions.tags)
    )
      throw new Error("Production tag runbook requires human approval before completion: " + id);
    const linked = ledger.db
      .query<{ release_id: string }, [string]>("SELECT release_id FROM releases WHERE runbook_id=?")
      .get(id);
    requireRunbookDelivery(
      ledger,
      linked ? detail(ledger, linked.release_id).items.map((item) => item.task_id) : rb.task_ids,
      actions,
    );
    if (linked) {
      if (!rb.approved_at) throw new Error("Release runbook requires human approval");
      requireActionReceipts(ledger, linked.release_id, rb);
    }
    const ts = nowIso();
    ledger.db
      .query("UPDATE runbooks SET status = 'COMPLETED', completed_at = ? WHERE runbook_id = ?")
      .run(ts, id);
    return ledger.getRunbook(id)!;
  });
}

export function revokeRunbook(ledger: LedgerReader, runbook_id: string, session?: string): RunbookRecord {
  const id = runbook_id.trim().toLowerCase();
  return withImmediateTx(ledger.db, () => {
    const rb = ledger.getRunbook(id);
    if (!rb) throw new Error(`Runbook not found: ${id}`);
    const active = ledger.db
      .query<{ approved_session_id: string }, [string]>(
        "SELECT e.approved_session_id FROM fast_track_envelopes e JOIN exact_ship_envelopes b ON e.envelope_id=b.envelope_id WHERE b.runbook_id=? AND e.status='ACTIVE'",
      )
      .get(id);
    if (active && session !== active.approved_session_id)
      throw new Error("Use the approving root session to revoke this active authorization");
    const ts = nowIso();
    ledger.db
      .query("UPDATE runbooks SET status = 'REVOKED', revoked_at = ? WHERE runbook_id = ?")
      .run(ts, id);
    ledger.db
      .query("UPDATE releases SET status='VERIFIED', updated_at=? WHERE runbook_id=? AND status='APPROVED'")
      .run(ts, id);
    return ledger.getRunbook(id)!;
  });
}
