import { canonicalRepoPath } from "../../workbench/config";
import { proveChildAttachment, requireFreeParentAttachment } from "../child-facts/child-attachments";
import { hasChildDisposition } from "../child-facts/children";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import {
  nowIso,
  VALID_DEPTHS,
  type DeliveryEndpoint,
  type EventRecord,
  type LedgerReader,
  type TaskRecord,
  type VerificationDepth,
} from "../base/types";
import {
  assertRepoBranchFreeForOpenTask,
  resolveBase,
  validEndpoint,
  requireChildEndpoint,
  requireIndependentChildSession,
  endpointRank,
} from "./task-rules";
import { attachRepoInTx } from "./task-attachments";
export { type AttachRepoParams, attachRepo, type DetachRepoParams, detachRepo } from "./task-attachments";

export { childEndpointRank } from "./task-rules";

export interface OpenTaskParams {
  workflow_version?: "0.4" | "0.5";
  task_id: string;
  parent_task_id?: string | null;
  title: string;
  endpoint: DeliveryEndpoint;
  depth: VerificationDepth;
  repo?: string;
  branch?: string;
  worktree?: string | null;
  base_sha?: string | null;
  head_sha?: string | null;
  actor?: string;
  session_id?: string | null;
}

export function openTask(
  ledger: LedgerReader,
  params: OpenTaskParams,
): { task: TaskRecord; event: EventRecord } {
  const parentId = params.parent_task_id ?? null;
  if (parentId !== null) requireChildEndpoint(params.task_id, params.endpoint);
  else if (
    !(params.workflow_version === "0.4" && params.endpoint === "fat") &&
    !validEndpoint(ledger.workbenchRoot, params.endpoint)
  ) {
    throw new Error(`Invalid endpoint: ${params.endpoint}`);
  }
  if (!VALID_DEPTHS.has(params.depth)) {
    throw new Error(`Invalid verification depth: ${params.depth}`);
  }
  if (params.repo) params = { ...params, repo: canonicalRepoPath(ledger.workbenchRoot, params.repo) };
  if (!/^[a-zA-Z0-9._-]{3,80}$/.test(params.task_id)) {
    throw new Error(`Invalid task_id "${params.task_id}" (use 3-80 chars of a-zA-Z0-9._-)`);
  }

  return withImmediateTx(ledger.db, () => {
    if (parentId !== null) {
      requireIndependentChildSession(ledger, params.task_id, parentId, params.session_id);
      if (Boolean(params.repo) !== Boolean(params.branch))
        throw new Error("Child task attachment requires both repository and branch");
    }
    const existing = ledger.db.query("SELECT task_id FROM tasks WHERE task_id = ?").get(params.task_id);
    if (existing) {
      throw new Error(`Task already exists: ${params.task_id}`);
    }
    if (params.repo && params.branch) {
      assertRepoBranchFreeForOpenTask(ledger.db, params.repo, params.branch, params.task_id);
    }

    const explicitBase = resolveBase(
      ledger.workbenchRoot,
      params.repo,
      params.branch,
      params.worktree,
      params.base_sha,
    );
    const childProof =
      parentId !== null && params.repo && params.branch
        ? proveChildAttachment(
            ledger,
            { task_id: params.task_id, parent_task_id: parentId },
            { repo: params.repo, branch: params.branch },
            resolveTaskCheckout(
              ledger.workbenchRoot,
              {
                repo: params.repo,
                branch: params.branch,
                worktree: params.worktree ?? null,
              },
              true,
            ).dir,
            explicitBase,
          )
        : undefined;
    if (childProof && params.head_sha != null && params.head_sha !== childProof.head)
      throw new Error("--head does not match the child branch head " + childProof.head);
    const base = childProof?.base ?? explicitBase;
    const head = childProof?.head ?? params.head_sha ?? base;
    const ts = nowIso();
    ledger.db
      .query(
        `INSERT INTO tasks (
          task_id, title, status, endpoint, verification_depth,
          open_blockers, last_verified_sha, tip_hash, created_at, updated_at, closed_at, parent_task_id
        ) VALUES (?, ?, 'OPEN', ?, ?, 0, '{}', 'PENDING', ?, ?, NULL, ?)`,
      )
      .run(params.task_id, params.title, params.endpoint, params.depth, ts, ts, parentId);

    const event = appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "TASK_OPENED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      repo: params.repo,
      branch: params.branch,
      sha: head,
      ts,
      payload: {
        title: params.title,
        endpoint: params.endpoint,
        assumptions_gate: true,
        spec_confirm_gate: true,
        ...(params.workflow_version !== "0.4" && { workflow_version: "0.5", specs_only: true }),
        verification_depth: params.depth,
        base_sha: base,
        ...(parentId !== null && { parent_task_id: parentId }),
      },
    });

    if (params.repo && params.branch) {
      attachRepoInTx(
        ledger,
        {
          task_id: params.task_id,
          repo: params.repo,
          branch: params.branch,
          worktree: params.worktree ?? null,
          base_sha: base,
          head_sha: head,
          actor: params.actor ?? "agent",
          session_id: params.session_id,
        },
        childProof,
      );
    }

    const task = ledger.getTask(params.task_id)!;
    return { task, event };
  });
}

export interface ReopenTaskParams {
  task_id: string;
  endpoint?: DeliveryEndpoint;
  depth?: VerificationDepth;
  reason?: string;
  actor?: string;
  session_id?: string | null;
}

export function reopenTask(
  ledger: LedgerReader,
  params: ReopenTaskParams,
): { task: TaskRecord; event: EventRecord } {
  return withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(params.task_id);
    if (task?.parent_task_id) requireChildEndpoint(task.task_id, params.endpoint ?? task.endpoint);
    else if (params.endpoint !== undefined && !validEndpoint(ledger.workbenchRoot, params.endpoint))
      throw new Error(`Invalid endpoint: ${params.endpoint}`);
    if (params.depth !== undefined && !VALID_DEPTHS.has(params.depth))
      throw new Error(`Invalid verification depth: ${params.depth}`);
    if (!task) throw new Error(`Task not found: ${params.task_id}`);
    if (task.status !== "CLOSED") {
      throw new Error(`Only CLOSED tasks can be reopened (task ${params.task_id} is ${task.status})`);
    }
    const nextEndpoint = params.endpoint !== undefined ? params.endpoint : task.endpoint;
    const nextDepth = params.depth !== undefined ? params.depth : task.verification_depth;
    const isDowngrade = endpointRank(task, nextEndpoint) < endpointRank(task, task.endpoint);
    if (isDowngrade) {
      if (nextEndpoint === "investigation") {
        throw new Error(
          `Cannot downgrade development task ${params.task_id} (${task.endpoint}) to investigation`,
        );
      }
      if (!params.reason?.trim()) {
        throw new Error(
          `Downgrading endpoint (${task.endpoint} -> ${nextEndpoint}) requires a non-empty --reason`,
        );
      }
    }
    if (task.parent_task_id) {
      requireIndependentChildSession(ledger, task.task_id, task.parent_task_id, params.session_id);
      if (hasChildDisposition(ledger, task.parent_task_id, task.task_id))
        throw new Error("Cannot reopen child task " + task.task_id + " after a parent disposition");
    }
    for (const r of ledger.getTaskRepos(params.task_id)) {
      assertRepoBranchFreeForOpenTask(ledger.db, r.repo, r.branch, params.task_id);
      if (task.parent_task_id) {
        if (!r.base_sha)
          throw new Error("Cannot reopen child task without original attachment base: " + r.repo);
        proveChildAttachment(ledger, task, r, resolveTaskCheckout(ledger.workbenchRoot, r).dir, r.base_sha);
      } else requireFreeParentAttachment(ledger, task.task_id, r);
    }
    const ts = nowIso();
    ledger.db
      .query(
        `UPDATE tasks
         SET status = 'OPEN', closed_at = NULL, endpoint = ?, verification_depth = ?, updated_at = ?
         WHERE task_id = ?`,
      )
      .run(nextEndpoint, nextDepth, ts, params.task_id);
    const event = appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "TASK_REOPENED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      ts,
      payload: {
        prev_endpoint: task.endpoint,
        endpoint: nextEndpoint,
        prev_depth: task.verification_depth,
        verification_depth: nextDepth,
        reason: params.reason ?? "",
        ...(isDowngrade ? { downgrade: true } : {}),
      },
    });
    return { task: ledger.getTask(params.task_id)!, event };
  });
}

export interface UpdateEndpointParams {
  task_id: string;
  endpoint: DeliveryEndpoint;
  reason?: string;
  actor?: string;
  session_id?: string | null;
}

export function updateEndpoint(
  ledger: LedgerReader,
  params: UpdateEndpointParams,
): { task: TaskRecord; event: EventRecord } {
  return withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(params.task_id);
    if (task?.parent_task_id) requireChildEndpoint(task.task_id, params.endpoint);
    else if (!validEndpoint(ledger.workbenchRoot, params.endpoint))
      throw new Error(`Invalid endpoint: ${params.endpoint}`);
    if (!task) throw new Error(`Task not found: ${params.task_id}`);
    if (task.status !== "OPEN") {
      throw new Error(`Cannot update endpoint on ${task.status} task: ${params.task_id}`);
    }
    const isDowngrade = endpointRank(task, params.endpoint) < endpointRank(task, task.endpoint);
    if (isDowngrade) {
      if (params.endpoint === "investigation") {
        throw new Error(
          `Cannot downgrade development task ${params.task_id} (${task.endpoint}) to investigation; use 'forge ledger cancel ${params.task_id} --reason ...' or 'forge ledger close ${params.task_id} --force-incomplete --reason ...'`,
        );
      }
      if (!params.reason?.trim()) {
        throw new Error(
          `Downgrading endpoint (${task.endpoint} -> ${params.endpoint}) requires a non-empty --reason`,
        );
      }
    }
    const ts = nowIso();
    ledger.db
      .query("UPDATE tasks SET endpoint = ?, updated_at = ? WHERE task_id = ?")
      .run(params.endpoint, ts, params.task_id);
    const event = appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "ENDPOINT_UPDATED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      ts,
      payload: {
        prev_endpoint: task.endpoint,
        endpoint: params.endpoint,
        reason: params.reason ?? "",
        ...(isDowngrade ? { downgrade: true } : {}),
      },
    });
    return { task: ledger.getTask(params.task_id)!, event };
  });
}

export function retargetTask(ledger: LedgerReader, params: UpdateEndpointParams & { depth?: string }) {
  return withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(params.task_id);
    if (task?.parent_task_id) requireChildEndpoint(task.task_id, params.endpoint);
    else if (!["local", "pr", "fat", "prod"].includes(params.endpoint))
      throw new Error("Invalid retarget endpoint: " + params.endpoint);
    if (params.depth !== undefined && params.depth !== "targeted" && params.depth !== "full")
      throw new Error("Invalid verification depth: " + params.depth);
    const reason = params.reason?.trim();
    if (!reason) throw new Error("Retarget requires a non-empty --reason");
    if (!task) throw new Error("Task not found: " + params.task_id);
    if (task.status !== "OPEN")
      throw new Error("Cannot retarget a " + task.status + " task: " + params.task_id);
    const depth = params.depth ?? task.verification_depth;
    const ts = nowIso();
    ledger.db
      .query("UPDATE tasks SET endpoint=?, verification_depth=?, updated_at=? WHERE task_id=?")
      .run(params.endpoint, depth, ts, params.task_id);
    const event = appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "TASK_RETARGETED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      ts,
      payload: {
        prev_endpoint: task.endpoint,
        endpoint: params.endpoint,
        prev_depth: task.verification_depth,
        depth,
        reason,
      },
    });
    return { task: ledger.getTask(params.task_id)!, event };
  });
}
