import { mkdtempSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { withImmediateTx } from "../base/transactions";
import type { LedgerReader } from "../base/types";
import { ensurePrivateIgnored } from "../../shared/audit-ignore";
import { redactAuditText } from "../../shared/redact";
import {
  rolloutPrefixesFile,
  trackRolloutPrefixes,
  type RolloutPrefix,
} from "../../rollout/rollout-prefixes";
import { legacyArchiveText, prepareLegacyArchive, type ArchiveLedger } from "./files-legacy";
import {
  auditChild,
  auditDirectory,
  auditStat,
  auditRoot,
  backupName,
  inspectBatch,
  removeBatch,
  requireAuditTask,
  tempPrefix,
  writePrivateFile,
} from "./files-path";
import { restoreOwnedAudit } from "./files-staging";
import { captureEvidence } from "../archive-facts/summary-evidence";
import { buildAudit, summaryMarkdown, type Summary } from "./summary";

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

/** Identify the currently published directory and files, including trace deletion in place. */
export function auditBatchVersion(root: string, task: string) {
  const directory = auditStat(root);
  const batches: unknown[][] = [];
  const version = (path: string) => {
    const entry = auditStat(path);
    return entry && [entry.dev, entry.ino, entry.size, entry.mtimeMs, entry.ctimeMs, entry.mode];
  };
  for (const name of [task, backupName(task)]) {
    const path = auditChild(root, name);
    if (!auditDirectory(path, true)) {
      batches.push([]);
      continue;
    }
    batches.push([
      version(path),
      ...["summary.json", "summary.md", "trace.jsonl", "refresh-session", rolloutPrefixesFile].map((file) =>
        version(auditChild(path, file)),
      ),
    ]);
  }
  return JSON.stringify([directory?.dev, directory?.ino, ...batches]);
}

/** Write the whole private batch outside the publication lock. */
export function prepareAuditDraft(
  root: string,
  summary: Summary,
  trace: ReturnType<typeof buildAudit>["trace"] | undefined,
  session?: string,
  prefixes?: RolloutPrefix[],
) {
  const draft = mkdtempSync(join(root, tempPrefix));
  try {
    auditDirectory(draft, true);
    writePrivateFile(join(draft, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
    writePrivateFile(join(draft, "summary.md"), summaryMarkdown(summary));
    if (trace) {
      const lines = trace.map((record) => JSON.stringify(record));
      writePrivateFile(join(draft, "trace.jsonl"), lines.length ? lines.join("\n") + "\n" : "");
    }
    // Persist an explicit anchor only if it is unchanged by audit redaction.
    if (session && summary.archive_status === "partial") {
      const safe =
        /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(session) && redactAuditText(session) === session;
      writePrivateFile(join(draft, "refresh-session"), safe ? session : "");
    }
    if (prefixes && summary.warnings.includes("Turn boundaries are incomplete"))
      writePrivateFile(join(draft, rolloutPrefixesFile), JSON.stringify(prefixes));
    return draft;
  } catch (error) {
    removeBatch(draft);
    throw error;
  }
}

/** Install a validated batch with the existing backup and compatibility protocol. */
export function publishAudit(
  ledger: Pick<LedgerReader, "db" | "workbenchRoot">,
  task: string,
  root: string,
  draft: string,
  publishLegacy?: (() => void) | null,
) {
  if (auditRoot(ledger.workbenchRoot) !== root || !inspectBatch(draft))
    throw new Error("Audit draft is unavailable");
  if (publishLegacy !== null) restoreOwnedAudit(ledger.db, root, task);
  const visible = auditChild(root, task);
  const backup = auditChild(root, backupName(task));
  const hadPrevious = inspectBatch(visible);
  if (publishLegacy === null && (!hadPrevious || auditStat(backup)))
    throw new Error("Audit batch is unavailable for refresh");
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

function writeAudit(ledger: ArchiveLedger, taskId: string, options: AuditOptions, legacy: boolean) {
  requireAuditTask(taskId);
  if (ledger.db.inTransaction)
    throw new Error(
      "Audit publication requires a committed ledger state. Retry with forge ledger archive <task_id>.",
    );
  const snapshot = captureEvidence(ledger, taskId, options.session);
  let draft: string | undefined;
  let legacyDraft: ReturnType<typeof prepareLegacyArchive> | undefined;
  try {
    const root = auditRoot(ledger.workbenchRoot, true);
    if (!root) throw new Error("Audit directory is unavailable");
    const previous = auditBatchVersion(root, taskId);
    const prefixes = trackRolloutPrefixes();
    const { summary, trace } = buildAudit(snapshot, !options.noTrace, undefined, prefixes);
    withImmediateTx(ledger.db, () => {
      if (auditRoot(ledger.workbenchRoot) !== root) throw new Error("Audit directory changed");
      ensurePrivateIgnored(ledger.workbenchRoot, ["audit"]);
    });
    draft = prepareAuditDraft(
      root,
      summary,
      options.noTrace ? undefined : trace,
      options.session,
      prefixes.recorded(),
    );
    if (legacy) {
      legacyDraft = prepareLegacyArchive(
        ledger,
        taskId,
        snapshot.task.closed_at ?? snapshot.task.updated_at,
        legacyArchiveText(snapshot.task, snapshot.repos, snapshot.events),
      );
    }
    const pending = withImmediateTx(
      ledger.db,
      () => {
        const task = ledger.getTask(taskId);
        if (
          !task ||
          task.tip_hash !== snapshot.task.tip_hash ||
          auditRoot(ledger.workbenchRoot) !== root ||
          auditBatchVersion(root, taskId) !== previous
        )
          return null;
        return publishAudit(ledger, taskId, root, draft!, legacyDraft?.publish);
      },
      { archiveFiles: true },
    );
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

function turnSealHint(taskId: string, options: AuditOptions = {}) {
  return `Later reads or a Hook can seal the archive after the turn ends. You can also run ${retryCommand(taskId, options)}.`;
}

export function auditTask(ledger: ArchiveLedger, taskId: string, options: AuditOptions = {}) {
  const result = writeAudit(ledger, taskId, options, true);
  if (result.warnings.includes("Turn boundaries are incomplete"))
    console.error(turnSealHint(taskId, options));
  return result;
}

export function autoAudit(
  ledger: ArchiveLedger,
  taskId: string,
  options: { legacy?: boolean; session?: string } = {},
): string | null {
  try {
    const result = writeAudit(ledger, taskId, { session: options.session }, options.legacy !== false);
    if (result.warnings.length) {
      const shown = result.warnings
        .slice(0, 3)
        .map((warning) => redactAuditText(warning).replace(/[\x00-\x1f\x7f]/g, " "));
      const extra = result.warnings.length - shown.length;
      console.error(
        `Audit archive for ${redactAuditText(taskId)} is ${result.archive_status}. ` +
          shown.join(" ") +
          (extra ? ` See the audit summary for ${extra} more warnings.` : "") +
          (result.warnings.includes("Turn boundaries are incomplete")
            ? " " + turnSealHint(taskId, { session: options.session })
            : ""),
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
