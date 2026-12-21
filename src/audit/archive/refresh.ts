import { lstatSync, readSync, type Stats } from "node:fs";
import { getTask, getTaskEvents, getTaskRepos } from "../../ledger/read-queries";
import { withLedgerPublicationLock } from "../../ledger/publication-lock";
import type { LedgerReader, TaskRecord } from "../../ledger/types";
import { withBoundRegularFile } from "../../shared/fs-safe";
import { redactAuditText } from "../../shared/redact";
import { validateSummary } from "../cost/cost-summary";
import { auditObservationEnd, sessionTime } from "../rollout/rollout";
import {
  findAuditSessionFiles,
  mergedRecords,
  RolloutInputChanged,
  type RolloutInputs,
} from "../rollout/rollout-files";
import {
  readRolloutPrefixes,
  rolloutPrefixesFile,
  rolloutPrefixesMaxBytes,
  verifyRolloutPrefixes,
} from "../rollout/rollout-prefixes";
import { auditBatchVersion, prepareAuditDraft, publishAudit } from "./files";
import {
  auditChild,
  auditDirectory,
  auditFile,
  auditRoot,
  auditStat,
  backupName,
  inspectBatch,
  removeBatch,
  validAuditTask,
} from "./files-path";
import { readAuditDatabase } from "./files-reader";
import { auditOwner, findStagedAudit } from "./files-staging-read";
import { buildAudit, type Summary } from "./summary";
import { captureEvidence } from "./summary-evidence";

export const incompleteTurnWarning = "Turn boundaries are incomplete";

type RefreshOptions = { deadline?: number; bytes?: number; candidates?: number; onError?: () => void };
type RefreshBudget = ReturnType<typeof createRefreshBudget>;

/** Share one deadline, byte allowance and candidate set across an entire read request. */
export function createRefreshBudget(options: RefreshOptions = {}) {
  const { deadline = Date.now() + 250, onError } = options;
  let candidates = options.candidates ?? 16;
  let bytes = options.bytes ?? 32 * 1024 * 1024;
  const seen = new Set<string>();
  const checkpoint = () => {
    if (Date.now() >= deadline) throw new RolloutInputChanged();
  };
  return {
    candidate(task: string) {
      if (candidates <= 0 || bytes <= 0 || seen.has(task) || Date.now() >= deadline) return false;
      candidates--;
      seen.add(task);
      return true;
    },
    checkpoint,
    readSize(limit: number) {
      checkpoint();
      if (bytes <= 0) throw new RolloutInputChanged();
      return Math.min(bytes, limit);
    },
    consume(size: number) {
      checkpoint();
      bytes -= size;
      if (bytes < 0) throw new RolloutInputChanged();
    },
    onError,
  };
}

function terminal(task: TaskRecord | null): task is TaskRecord {
  return task?.status === "CLOSED" || task?.status === "HANDED_OFF";
}

function identity(entry: Stats | null) {
  return entry && [entry.dev, entry.ino, entry.size, entry.mtimeMs, entry.ctimeMs, entry.mode].join(":");
}

/** Catch changes to observed capture files and inventory directories without rereading them. */
function inputWitnesses(budget: RefreshBudget) {
  const versions = new Map<string, ReturnType<typeof identity>>();
  const inputs: RolloutInputs = {
    ...budget,
    witness(path, entry) {
      budget.checkpoint();
      const version = identity(entry);
      if ((versions.has(path) && versions.get(path) !== version) || versions.size >= 8192)
        throw new RolloutInputChanged();
      versions.set(path, version);
    },
  };
  const unchanged = () => {
    for (const [path, version] of versions) {
      budget.checkpoint();
      if (identity(lstatSync(path, { throwIfNoEntry: false }) ?? null) !== version) return false;
    }
    return true;
  };
  return { inputs, unchanged };
}

/** Consume only the checked file length, aborting when its open descriptor differs. */
function readRefreshFile(path: string, file: Stats, budget: RefreshBudget) {
  budget.consume(file.size);
  return withBoundRegularFile(path, file, (fd, opened) => {
    if (identity(file) !== identity(opened) || opened.nlink !== 1) throw new RolloutInputChanged();
    const buffer = Buffer.allocUnsafe(file.size);
    for (let offset = 0; offset < buffer.length; ) {
      budget.checkpoint();
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!read) throw new RolloutInputChanged();
      offset += read;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  });
}

/** Open only a safe active batch and bind every member to the version used for the draft. */
function refreshableBatch(root: string, task: string, budget: RefreshBudget, explicitSession?: string) {
  const path = auditChild(root, task);
  if (!auditDirectory(path, true) || auditStat(auditChild(root, backupName(task)))) return null;
  const version = auditBatchVersion(root, task);
  const anchorPath = auditChild(path, "refresh-session");
  const anchor = auditFile(anchorPath);
  if (anchor && (anchor.size === 0 || anchor.size > 256)) return null;
  const session = anchor ? readRefreshFile(anchorPath, anchor, budget) : undefined;
  if (
    (explicitSession !== undefined && session !== explicitSession) ||
    (session !== undefined &&
      (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(session) || redactAuditText(session) !== session)) ||
    !budget.candidate(task) ||
    !inspectBatch(path)
  )
    return null;
  const summaryPath = auditChild(path, "summary.json");
  const file = auditFile(summaryPath);
  if (!file || !auditFile(auditChild(path, "summary.md")) || file.size > 4 * 1024 * 1024) return null;
  const content = readRefreshFile(summaryPath, file, budget);
  if (!content.includes(incompleteTurnWarning)) return null;
  const summary = validateSummary(JSON.parse(content), task);
  if (
    summary.task_id !== task ||
    summary.archive_status !== "partial" ||
    !summary.warnings.includes(incompleteTurnWarning)
  )
    return null;
  const prefixesPath = auditChild(path, rolloutPrefixesFile);
  const prefixes = auditFile(prefixesPath);
  if (!prefixes || prefixes.size > rolloutPrefixesMaxBytes) return null;
  const trace = !!auditFile(auditChild(path, "trace.jsonl"));
  if (auditBatchVersion(root, task) !== version) return null;
  return { summary, session, trace, version, prefixesPath, prefixes };
}

/** Refresh one archived terminal task. Readers retain the old summary on any failed safety check. */
export function refreshAudit(
  root: string,
  taskId: string,
  budget = createRefreshBudget(),
  explicitSession?: string,
): Summary | null {
  if (!validAuditTask(taskId)) return null;
  let draft: string | undefined;
  let draftRoot: string | null = null;
  let db: ReturnType<typeof readAuditDatabase> = null;
  try {
    budget.checkpoint();
    const audit = auditRoot(root);
    if (!audit) return null;
    const current = refreshableBatch(audit, taskId, budget, explicitSession);
    if (!current) return null;
    db = readAuditDatabase(root);
    if (!db) return null;
    const connection = db;
    connection.exec("PRAGMA busy_timeout = 0;");
    const task = getTask(connection, taskId);
    if (!terminal(task) || task.created_at !== current.summary.created_at) return null;
    const owner = auditOwner(connection, taskId);
    if (!owner || findStagedAudit(audit, taskId, owner, true)) return null;
    const ledger = {
      workbenchRoot: root,
      db: connection,
      getTask: (id) => getTask(connection, id),
      getTaskEvents: (id) => getTaskEvents(connection, id),
      getTaskRepos: (id) => getTaskRepos({ db: connection, workbenchRoot: root }, id),
    } satisfies Pick<LedgerReader, "db" | "workbenchRoot" | "getTask" | "getTaskEvents" | "getTaskRepos">;
    const { inputs, unchanged } = inputWitnesses(budget);
    const previousSessions = new Set(current.summary.sessions.map(({ session_id }) => session_id));
    const files = findAuditSessionFiles([...previousSessions], inputs);
    if (!files.size || [...files.values()].some((group) => !group.length)) return null;
    const captured = Date.now();
    const since = Date.parse(current.summary.captured_at);
    const changed = [...files.values()].flat().some(({ path }) => {
      const entry = lstatSync(path);
      inputs.witness(path, entry);
      return Math.max(entry.mtimeMs, entry.ctimeMs) >= since;
    });
    if (!changed) return null;
    const evidence = captureEvidence(ledger, taskId, current.session);
    if (evidence.task.tip_hash !== task.tip_hash || !evidence.anchors.length) return null;
    const anchors = new Set(evidence.anchors);
    const captures = [...files.values()].flat();
    const anchored = captures.some(
      ({ id, alias }) => (id && anchors.has(id)) || (alias && anchors.has(alias)),
    );
    if (
      !anchored ||
      (current.session &&
        !captures.some(({ id, alias }) => id === current.session || alias === current.session))
    )
      return null;
    const start = Date.parse(task.created_at);
    const end = auditObservationEnd(evidence, captured);
    for (const group of files.values()) {
      const records = mergedRecords(group, () => {}, undefined, inputs, true);
      let open = false;
      sessionTime(
        records,
        (warning) => {
          if (warning === incompleteTurnWarning) open = true;
        },
        start,
        end,
        captured,
      );
      if (open) return null;
    }
    const previous = readRolloutPrefixes(readRefreshFile(current.prefixesPath, current.prefixes, budget));
    if (!previous) return null;
    const prefixes = verifyRolloutPrefixes(previous);
    const { summary, trace } = buildAudit(evidence, current.trace, inputs, prefixes);
    if (!prefixes.preserved()) return null;
    if (summary.archive_status === "no_rollout" || summary.warnings.includes(incompleteTurnWarning))
      return null;
    const rebuilt = new Set(summary.sessions.map(({ session_id }) => session_id));
    if ([...previousSessions].some((id) => !rebuilt.has(id))) return null;
    const overlaps = current.summary.overlapping_tasks ?? [];
    if (
      rebuilt.size !== previousSessions.size &&
      ((current.summary.shared_session && !summary.shared_session) ||
        overlaps.some((id) => !summary.overlapping_tasks.includes(id)))
    )
      return null;
    summary.overlapping_tasks = [...new Set([...summary.overlapping_tasks, ...overlaps])].sort();
    summary.shared_session ||= current.summary.shared_session === true;
    budget.checkpoint();
    if (!unchanged() || auditBatchVersion(audit, taskId) !== current.version) return null;
    draftRoot = audit;
    const prepared = prepareAuditDraft(audit, summary, current.trace ? trace : undefined, current.session);
    draft = prepared;
    return withLedgerPublicationLock(
      connection.filename,
      () => {
        const fresh = getTask(connection, taskId);
        if (
          !terminal(fresh) ||
          fresh.status !== task.status ||
          fresh.tip_hash !== task.tip_hash ||
          auditRoot(root) !== audit ||
          auditBatchVersion(audit, taskId) !== current.version ||
          !unchanged()
        )
          return null;
        budget.checkpoint();
        publishAudit(ledger, taskId, audit, prepared, null);
        draft = undefined;
        return summary;
      },
      true,
    );
  } catch {
    budget.onError?.();
    return null;
  } finally {
    db?.close();
    try {
      if (draft && auditRoot(root) === draftRoot) removeBatch(draft);
    } catch {
      budget.onError?.();
    }
  }
}
