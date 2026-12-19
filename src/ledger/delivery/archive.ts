import { autoAudit } from "../../audit/archive/files";
import { auditRoot, validAuditTask } from "../../audit/archive/files-path";
import { restoreStagedAudit, stageTaskAudit, type StagedAudit } from "../../audit/archive/files-staging";
import { auditPruneWarning, reconcileStagedAudits, retryPruneItems } from "../../audit/archive/prune";
import { childCloseSnapshot } from "../absorb/child-closure";
import { requireResolvedChildren } from "../absorb/children";
import type { TaskReader } from "../queries";
import { removeTaskRunDirectory } from "../task-runs";
import { appendEventInTx, withImmediateTx } from "../transactions";
import { nowIso, type LedgerReader, type TaskRecord } from "../types";
import { captureGateSnapshot } from "../readiness/gate-snapshot-capture";
import { checkCloseReadiness } from "./close-readiness";

export interface CloseTaskParams {
  task_id: string;
  summary?: string;
  archive?: boolean;
  forceIncomplete?: boolean;
  forceReason?: string;
  actor?: string;
  session_id?: string | null;
  runtimeSessionId?: string;
}

/** Close atomically with the accepted or forced gate snapshot, then optionally publish the audit archive. */
export function closeTask(
  ledger: TaskReader,
  params: CloseTaskParams,
): { task: TaskRecord; archivePath: string | null } {
  const closeEvent = withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(params.task_id);
    if (!task) throw new Error(`Task not found: ${params.task_id}`);
    if (task.status !== "OPEN") {
      throw new Error(`Task ${params.task_id} is already ${task.status}`);
    }
    requireResolvedChildren(ledger, params.task_id);

    const force = !!params.forceIncomplete;
    if (force && !params.forceReason?.trim()) {
      throw new Error("--force-incomplete requires --reason <text>");
    }
    const checked = checkCloseReadiness(ledger, task, force);
    const { baselineWaivers, evidenceWaivers, verified } = checked;
    const ts = nowIso();
    const gate_snapshot = captureGateSnapshot(
      {
        captured_at: ts,
        endpoint: task.endpoint,
        force_incomplete: force,
        force_reason: force ? params.forceReason! : null,
      },
      checked.attachments,
      checked.metadata,
      checked.missing,
    );
    const event = appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "TASK_CLOSED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      ts,
      payload: {
        summary: params.summary ?? "",
        gate_snapshot,
        ...(baselineWaivers.length && { baseline_waivers: baselineWaivers }),
        ...(evidenceWaivers.length && { evidence_waivers: evidenceWaivers }),
        ...(params.forceIncomplete ? { force_incomplete: true, force_reason: params.forceReason } : {}),
        ...(task.parent_task_id && !params.forceIncomplete && childCloseSnapshot(ledger, task, verified)),
      },
    });
    ledger.db
      .query("UPDATE tasks SET status = 'CLOSED', closed_at = ?, updated_at = ? WHERE task_id = ?")
      .run(ts, ts, params.task_id);
    return event;
  });

  const task = ledger.getTask(params.task_id)!;
  const close =
    params.runtimeSessionId && params.runtimeSessionId === closeEvent.session_id
      ? {
          taskId: closeEvent.task_id,
          sessionId: params.runtimeSessionId,
          closedAt: closeEvent.ts,
          tipHash: closeEvent.entry_hash,
          workbenchRoot: ledger.workbenchRoot,
        }
      : undefined;
  const archivePath = params.archive === false ? null : autoAudit(ledger, task.task_id, { close });
  return { task, archivePath };
}

export interface CancelTaskParams {
  task_id: string;
  reason: string;
  actor?: string;
  session_id?: string | null;
}

export function cancelTask(ledger: LedgerReader, params: CancelTaskParams): TaskRecord {
  withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(params.task_id);
    if (!task) throw new Error(`Task not found: ${params.task_id}`);
    if (task.status !== "OPEN") {
      throw new Error(`Task ${params.task_id} is already ${task.status}`);
    }
    requireResolvedChildren(ledger, params.task_id);
    const ts = nowIso();
    appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "TASK_CANCELLED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      ts,
      payload: { reason: params.reason },
    });
    ledger.db
      .query("UPDATE tasks SET status = 'CANCELLED', closed_at = ?, updated_at = ? WHERE task_id = ?")
      .run(ts, ts, params.task_id);
  });
  return ledger.getTask(params.task_id)!;
}

export interface PruneParams {
  beforeDays: number;
  apply: boolean;
}

export function prune(
  ledger: LedgerReader,
  params: PruneParams,
): {
  cutoff: string;
  candidates: string[];
  deleted: string[];
  warnings?: string[];
} {
  const cutoff = new Date(Date.now() - params.beforeDays * 86400_000).toISOString();
  const eligible = `status IN ('CLOSED', 'CANCELLED') AND COALESCE(closed_at, updated_at) < ? AND parent_task_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM tasks child WHERE child.parent_task_id=tasks.task_id)
     AND NOT EXISTS (SELECT 1 FROM release_items r WHERE r.task_id=tasks.task_id)
     AND NOT EXISTS (SELECT 1 FROM fast_track_envelopes f JOIN exact_ship_envelopes e ON e.envelope_id=f.envelope_id WHERE f.task_id=tasks.task_id)`;
  const selectCandidates = () => {
    const rows = ledger.db
      .query(`SELECT task_id FROM tasks WHERE ${eligible} ORDER BY created_at ASC`)
      .all(cutoff) as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  };
  const getAuditRoot = () => {
    try {
      return auditRoot(ledger.workbenchRoot, false, !params.apply);
    } catch {
      throw new Error(
        "Audit prune could not access the audit directory safely. Retry with forge ledger prune --before <days>.",
      );
    }
  };
  if (!params.apply) {
    const warnings = reconcileStagedAudits(ledger, getAuditRoot(), false);
    return { cutoff, candidates: selectCandidates(), deleted: [], ...(warnings.length ? { warnings } : {}) };
  }
  if (ledger.db.inTransaction) throw new Error("Prune requires its own ledger transaction");
  const staged: StagedAudit[] = [];
  let failure = "apply ledger changes";
  let failedTask = "pending audits";
  let result: { cutoff: string; candidates: string[]; deleted: string[]; warnings: string[] };
  try {
    result = withImmediateTx(ledger.db, () => {
      const root = getAuditRoot();
      const warnings = reconcileStagedAudits(ledger, root, true);
      const candidates = selectCandidates();
      const remove = ledger.db.query(`DELETE FROM tasks WHERE task_id = ? AND ${eligible}`);
      const deleted: string[] = [];
      for (const id of candidates) {
        failedTask = id;
        failure = "stage";
        const item = root && validAuditTask(id) ? stageTaskAudit(ledger.db, root, id) : null;
        if (item) staged.push(item);
        failure = "delete";
        removeTaskRunDirectory(ledger.workbenchRoot, id);
        if (remove.run(id, cutoff).changes > 0) deleted.push(id);
        else if (item) {
          restoreStagedAudit(item);
          staged.pop();
        }
      }
      failure = "commit changes for";
      ledger.db.query("DELETE FROM exemptions WHERE expires_at IS NOT NULL AND expires_at < ?").run(nowIso());
      return { cutoff, candidates, deleted, warnings };
    });
  } catch {
    const warnings = retryPruneItems(ledger, staged);
    throw new Error([auditPruneWarning(failedTask, failure), ...warnings].join("\n"));
  }
  result.warnings.push(...retryPruneItems(ledger, staged));
  if (result.deleted.length) ledger.db.exec("VACUUM;");
  const { warnings, ...counts } = result;
  return { ...counts, ...(warnings.length ? { warnings } : {}) };
}
