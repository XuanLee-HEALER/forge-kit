import { mkdtempSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { withImmediateTx } from "../../ledger/transactions";
import type { LedgerReader } from "../../ledger/types";
import type { CloseCapture } from "../rollout/close-turn";
import { ensurePrivateIgnored } from "../../shared/audit-ignore";
import { redactAuditText } from "../../shared/redact";
import { legacyArchiveText, prepareLegacyArchive, type ArchiveLedger } from "./files-legacy";
import {
  auditChild,
  auditDirectory,
  auditRoot,
  backupName,
  inspectBatch,
  removeBatch,
  requireAuditTask,
  tempPrefix,
  writePrivateFile,
} from "./files-path";
import { restoreOwnedAudit } from "./files-staging";
import { captureEvidence } from "./summary-evidence";
import { buildAudit, summaryMarkdown } from "./summary";

interface AuditOptions {
  session?: string;
  noTrace?: boolean;
}

function retryCommand(task: string, options: AuditOptions = {}) {
  const visible = redactAuditText(task) === task ? task : "<task_id>";
  const parts = ["forge ledger archive"];
  if (!task.startsWith("-")) parts.push(visible);
  if (options.session) {
    const id = options.session;
    parts.push(
      "--session",
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id) && redactAuditText(id) === id ? id : "<original-session-id>",
    );
  }
  if (options.noTrace) parts.push("--no-trace");
  if (task.startsWith("-")) parts.push("--", visible);
  return parts.join(" ");
}

function publishAudit(
  ledger: LedgerReader,
  task: string,
  root: string,
  draft: string,
  publishLegacy?: () => void,
) {
  if (auditRoot(ledger.workbenchRoot) !== root || !inspectBatch(draft))
    throw new Error("Audit draft is unavailable");
  restoreOwnedAudit(ledger.db, root, task);
  const visible = auditChild(root, task);
  const backup = auditChild(root, backupName(task));
  const hadPrevious = inspectBatch(visible);
  if (hadPrevious) renameSync(visible, backup);
  let installed = false;
  try {
    renameSync(draft, visible);
    installed = true;
    publishLegacy?.();
  } catch (error) {
    if (installed) renameSync(visible, draft);
    if (hadPrevious) renameSync(backup, visible);
    throw error;
  }
  if (!hadPrevious) return false;
  try {
    removeBatch(backup);
    return false;
  } catch {
    return true;
  }
}

function writeAudit(
  ledger: ArchiveLedger,
  taskId: string,
  options: AuditOptions,
  legacy: boolean,
  close?: CloseCapture,
) {
  requireAuditTask(taskId);
  if (ledger.db.inTransaction)
    throw new Error(
      "Audit publication requires a committed ledger state. Retry with forge ledger archive <task_id>.",
    );
  const snapshot = captureEvidence(ledger, taskId, options.session);
  let draft: string | undefined;
  let legacyDraft: ReturnType<typeof prepareLegacyArchive> | undefined;
  try {
    const { summary, trace } = buildAudit(snapshot, !options.noTrace, close);
    const root = auditRoot(ledger.workbenchRoot, true);
    if (!root) throw new Error("Audit directory is unavailable");
    withImmediateTx(ledger.db, () => {
      if (auditRoot(ledger.workbenchRoot) !== root) throw new Error("Audit directory changed");
      ensurePrivateIgnored(ledger.workbenchRoot, ["audit"]);
    });
    draft = mkdtempSync(join(root, tempPrefix));
    auditDirectory(draft, true);
    writePrivateFile(join(draft, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
    writePrivateFile(join(draft, "summary.md"), summaryMarkdown(summary));
    if (!options.noTrace) {
      const lines = trace.map((record: unknown) => JSON.stringify(record));
      writePrivateFile(join(draft, "trace.jsonl"), lines.length ? lines.join("\n") + "\n" : "");
    }
    if (legacy) {
      legacyDraft = prepareLegacyArchive(
        ledger,
        taskId,
        snapshot.task.closed_at ?? snapshot.task.updated_at,
        legacyArchiveText(snapshot.task, snapshot.repos, snapshot.events),
      );
    }
    const pending = withImmediateTx(ledger.db, () => {
      const task = ledger.getTask(taskId);
      if (!task || task.tip_hash !== snapshot.task.tip_hash) return null;
      return publishAudit(ledger, taskId, root, draft!, legacyDraft?.publish);
    });
    if (pending === null) throw new Error("task changed during archive");
    const warnings = [...summary.warnings];
    if (pending) warnings.push("A previous audit batch remains pending cleanup");
    return {
      archivePath: legacyDraft?.archivePath ?? null,
      archive_status: summary.archive_status,
      warnings,
    };
  } catch (error) {
    const reason =
      error instanceof Error && error.message === "task changed during archive"
        ? "task changed during archive"
        : "archive files could not be prepared or published safely";
    throw new Error(
      `Audit archive failed for ${redactAuditText(taskId)} (${reason}). Check the archive destination, then retry ${retryCommand(taskId, options)}.`,
    );
  } finally {
    // Each failed publication leaves the previous batch in its destination or the marked backup.
    try {
      if (draft && auditRoot(ledger.workbenchRoot) === dirname(draft)) removeBatch(draft);
    } catch {
      /* A private draft can be inspected independently. */
    }
    try {
      legacyDraft?.cleanup();
    } catch {
      /* The legacy draft stays in its private directory. */
    }
  }
}

export function auditTask(ledger: ArchiveLedger, taskId: string, options: AuditOptions = {}) {
  return writeAudit(ledger, taskId, options, true);
}

export function autoAudit(
  ledger: ArchiveLedger,
  taskId: string,
  options: { legacy?: boolean; close?: CloseCapture } = {},
): string | null {
  try {
    const result = writeAudit(ledger, taskId, {}, options.legacy !== false, options.close);
    if (result.warnings.length) {
      const shown = result.warnings
        .slice(0, 3)
        .map((warning) => redactAuditText(warning).replace(/[\x00-\x1f\x7f]/g, " "));
      const extra = result.warnings.length - shown.length;
      console.error(
        `Audit archive for ${redactAuditText(taskId)} is ${result.archive_status}. ` +
          shown.join(" ") +
          (extra ? ` See the audit summary for ${extra} more warnings.` : ""),
      );
    }
    return result.archivePath;
  } catch {
    const state = ledger.getTask(taskId)?.status ?? "unavailable";
    console.error(
      `Audit archive failed for ${redactAuditText(taskId)} after task status ${state}. Check the archive destination, then retry ${retryCommand(taskId)}.`,
    );
    return null;
  }
}

export { listAuditTasks, readAuditDatabase, readAuditSummary, readAuditSummaryValue } from "./files-reader";
