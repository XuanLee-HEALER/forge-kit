import { accessSync, constants, lstatSync, readdirSync, type Stats } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { withBoundDirectory } from "../../shared/fs-safe-directory";
import { isPathWithin } from "../../shared/fs-safe";
import { canonicalizeMaybePath } from "../../shared/path";
import { loadRunsCleanup, type RunsCleanup } from "../../workbench/instance-runs-cleanup";
import { isPrunableStatus, sameCleanupTask } from "../base/prune-eligibility";
import { withImmediateTx } from "../base/transactions";
import { recentCaches } from "./runs-recent";
import { crossTaskActivity, livePaths } from "./runs-live";
import type { LedgerReader, TaskRecord } from "../base/types";
import { hasSharedRunDirectory } from "./run-directory-owners";
import {
  MiB,
  runsDirectory,
  trackReports,
  taskRules,
  type Scan,
  type CleanupOperation,
  scanDirectory,
  recheckAncestors,
  recheckContents,
} from "./runs-scan";

/** Preview or delete disposable terminal task entries using the scan's original identities. */
export function pruneHeavyRuns(ledger: LedgerReader, apply: boolean, taskIds?: string[]) {
  return cleanupRuns(ledger, "heavy", apply, taskIds);
}

/** Explicitly opted-in OPEN cache cleanup. */
export function pruneActiveCaches(ledger: LedgerReader, apply: boolean, taskIds?: string[]) {
  return cleanupRuns(ledger, "active", apply, taskIds);
}

/** Select by lifecycle operation and apply one disjoint set of snapshot-bound candidates. */
export function cleanupRuns(
  ledger: LedgerReader,
  operation: CleanupOperation,
  apply: boolean,
  taskIds?: string[],
  closed?: TaskRecord,
  expectedPolicy?: RunsCleanup,
  inputPaths: readonly string[] = [],
) {
  const config = loadRunsCleanup(ledger.workbenchRoot);
  if (expectedPolicy && JSON.stringify(config) !== JSON.stringify(expectedPolicy))
    throw new Error("Cleanup policy changed before applying");
  const eligible = (status: unknown) =>
    operation === "close"
      ? status === "CLOSED"
      : operation === "active"
        ? status === "OPEN"
        : isPrunableStatus(status) ||
          (operation === "verify" && config.allow_active_task_cleanup && status === "OPEN");
  const builtin = operation === "heavy" || operation === "close";

  const selected = taskIds?.length ? new Set(taskIds) : undefined;
  if (selected) {
    const invalid: string[] = [];
    for (const taskId of selected) {
      const task = ledger.getTask(taskId);
      if (!eligible(task?.status))
        invalid.push(`${JSON.stringify(taskId)} (${task?.status ?? "unknown task"})`);
    }
    if (invalid.length)
      throw new Error(
        `--task requires ${operation === "active" ? "OPEN tasks" : "terminal tasks (CLOSED, CANCELLED, ABANDONED)"}. Invalid task IDs: ${invalid.join(", ")}`,
      );
  }

  const enabled =
    operation === "close"
      ? config.triggers.includes("on_close")
      : operation === "verify"
        ? config.triggers.includes("before_verify") || config.triggers.includes("size_threshold")
        : config.triggers.includes("manual");
  const reason = !enabled
    ? "Cleanup trigger disabled"
    : operation === "active" && !config.allow_active_task_cleanup
      ? "Active task cleanup disabled (allow_active_task_cleanup)"
      : undefined;
  const configuredRuns = reason ? undefined : runsDirectory(ledger.workbenchRoot);
  const root = canonicalizeMaybePath(ledger.workbenchRoot);
  const dir = configuredRuns && join(root, ".workbench", "runs");
  const candidates: string[] = [],
    deleted: string[] = [],
    retained: string[] = [],
    failed: string[] = [];
  const uncertainty = new Set<string>();
  let estimated_bytes = 0,
    deleted_bytes = 0;
  if (dir) {
    const ancestors = new Map([root, dirname(dir), dir].map((path) => [path, lstatSync(path)]));
    const device = ancestors.get(dir)!.dev;
    if ([...ancestors.values()].some((stat) => !stat.isDirectory() || stat.dev !== device))
      throw new Error("Unsafe runs ancestry");
    const lexicalRoot = lstatSync(ledger.workbenchRoot);
    if (
      !lexicalRoot.isDirectory() ||
      lexicalRoot.dev !== device ||
      lexicalRoot.ino !== ancestors.get(root)!.ino
    )
      throw new Error("Workbench root changed");
    const activityCache = new Map<string, { paths: Set<string>; containers: Set<string> }>();
    const reports = trackReports(ledger, dir);
    reports.refresh();
    // Task IDs are ASCII and case-sensitive in the ledger. The volume may resolve aliases.
    const aliases = ledger.db.query<{ task_id: string }, [string]>(
      "SELECT task_id FROM tasks WHERE task_id = ? COLLATE NOCASE",
    );
    const hasSharedDirectory = (task: string, identity: Stats) =>
      hasSharedRunDirectory(
        dir,
        task,
        aliases.all(task).map(({ task_id }) => task_id),
        identity,
      );
    // Match exact entry names before touching any task directory. The volume may ignore case.
    for (const task of readdirSync(dir)) {
      if (selected && !selected.has(task)) continue;
      const path = join(dir, task);
      try {
        const identity = lstatSync(path);
        if (identity.isDirectory() && hasSharedDirectory(task, identity)) {
          retained.push(path);
          failed.push(path);
          continue;
        }
        const owner = ledger.getTask(task);
        if (!owner || !eligible(owner.status) || !identity.isDirectory()) {
          retained.push(path);
          continue;
        }
        if (closed && !sameCleanupTask(closed, owner)) throw new Error("Closed task changed");
        if (identity.dev !== device) throw new Error("Cross-device task directory");
        if (reports.entries.has(dir)) {
          retained.push(path);
          continue;
        }
        const attachments = JSON.stringify(ledger.getTaskRepos(task));
        const makeScan = (
          reportView: ReturnType<typeof trackReports>,
          retainedPaths: string[],
          failedPaths: string[],
          revalidation = false,
        ) => {
          const rules = taskRules(ledger, task, config, operation);
          const liveContainers = new Set<string>();
          const protectedPaths = livePaths(ledger, dir, path, device, inputPaths, liveContainers);
          if (owner.status === "OPEN")
            for (const recent of recentCaches(path, device, rules.select, config.keep_recent))
              protectedPaths.add(recent);
          const scan: Scan = {
            taskRoot: path,
            device,
            rules,
            reports: reportView,
            protectedPaths,
            uncertainty,
            liveContainers,
            snapshots: new Map(ancestors),
            directorySizes: new Map(),
            retained: retainedPaths,
            failed: failedPaths,
            candidates: [],
          };
          scan.snapshots.set(path, identity);
          scanDirectory(path, identity, scan, false, builtin);
          if (scan.candidates.length)
            crossTaskActivity(
              dir,
              path,
              device,
              protectedPaths,
              uncertainty,
              liveContainers,
              revalidation ? undefined : activityCache,
            );
          scan.candidates = scan.candidates.filter((item) => {
            if (
              ![...liveContainers].some((entry) => isPathWithin(item.path, entry)) &&
              ![...protectedPaths].some(
                (entry) => isPathWithin(entry, item.path) || isPathWithin(item.path, entry),
              )
            )
              return true;
            retainedPaths.push(item.path);
            return false;
          });
          return scan;
        };
        const scan = makeScan(reports, retained, failed);
        let scopeChanged = false;
        for (const item of scan.candidates) {
          candidates.push(item.path);
          estimated_bytes += item.bytes;
          if (!apply) continue;
          try {
            if (scopeChanged || !sameCleanupTask(owner, ledger.getTask(task))) {
              scopeChanged = true;
              throw new Error("Task changed");
            }
            recheckAncestors(root, item.path, scan.snapshots);
            accessSync(dirname(item.path), constants.W_OK | constants.X_OK);
            // Preserve the preliminary scan/recheck sequence before acquiring the ledger writer lock.
            recheckContents(item.path, scan);
            withImmediateTx(ledger.db, () =>
              withBoundDirectory(
                root,
                relative(root, dirname(item.path)).split("/"),
                (parent) => {
                  recheckAncestors(root, item.path, scan.snapshots);
                  recheckContents(item.path, scan);
                  const freshReports = trackReports(ledger, dir);
                  freshReports.refresh();
                  if (freshReports.protects(item.path))
                    throw new Error("Candidate now protects registered evidence");
                  if (hasSharedDirectory(task, identity)) {
                    if (!retained.includes(path)) retained.push(path);
                    throw new Error("Task directory is shared");
                  }
                  if (!sameCleanupTask(owner, ledger.getTask(task))) {
                    scopeChanged = true;
                    throw new Error("Task changed");
                  }
                  if (
                    JSON.stringify(loadRunsCleanup(ledger.workbenchRoot)) !== JSON.stringify(config) ||
                    JSON.stringify(ledger.getTaskRepos(task)) !== attachments
                  ) {
                    scopeChanged = true;
                    throw new Error("Cleanup policy or attachment changed");
                  }
                  const checkFailures: string[] = [];
                  const fresh = makeScan(freshReports, [], checkFailures, true);
                  if (!fresh.candidates.some((candidate) => isPathWithin(candidate.path, item.path)))
                    throw new Error("Candidate now protected or changed");
                  recheckContents(item.path, scan);
                  const onDeleted = (bytes: number) => {
                    deleted_bytes += bytes;
                  };
                  if (item.identity.isDirectory())
                    parent.removeTree(basename(item.path), scan.snapshots, onDeleted);
                  else parent.removeFile(basename(item.path), item.identity, onDeleted);
                },
                false,
              ),
            );
            deleted.push(item.path);
          } catch {
            failed.push(item.path);
          }
        }
      } catch {
        failed.push(path);
      }
    }
  }
  const paths = (entries: string[]) => [...new Set(entries)].map((path) => relative(root, path));
  return {
    apply,
    ...(reason && { reason }),
    candidates: paths(candidates),
    retained: paths(retained),
    failed: paths(failed),
    deleted: paths(deleted),
    ...(uncertainty.size ? { uncertain_paths: paths([...uncertainty]) } : {}),
    estimated_bytes,
    deleted_bytes,
  };
}

/** Measure logical bytes and collect bounded heavy-directory examples without following links. */
function measureTree(
  path: string,
  identity: Stats,
  device: number,
  failed: string[],
  sample: (path: string) => void,
  strict: boolean,
): number {
  if (identity.dev !== device) throw new Error("Cross-device entry");
  if (identity.isFile()) {
    if (strict) accessSync(path, constants.R_OK);
    if (basename(path) === ".git") sample(path);
    return identity.size;
  }
  if (identity.isSymbolicLink()) return 0;
  if (!identity.isDirectory()) throw new Error("Special file");
  if ([".git", "target", "node_modules"].includes(basename(path))) sample(path);
  let bytes = 0;
  for (const name of readdirSync(path)) {
    const child = join(path, name);
    try {
      bytes += measureTree(child, lstatSync(child), device, failed, sample, strict);
    } catch {
      failed.push(child);
    }
  }
  if (strict) {
    const current = lstatSync(path);
    if (
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      current.mtimeMs !== identity.mtimeMs ||
      current.ctimeMs !== identity.ctimeMs
    )
      throw new Error("Directory changed during size measurement");
  }
  return bytes;
}

/** Measure all same-device regular files, marking any incomplete scope. */
export function measureRuns(ledger: Pick<LedgerReader, "workbenchRoot" | "getTask">, strict = false) {
  const dir = runsDirectory(ledger.workbenchRoot);
  if (!dir) return { total: 0, failed: [], terminal: [], open: [], samples: [], tasks: [] };
  const identity = lstatSync(dir);
  const device = identity.dev;
  let total = 0;
  const terminal: { task: string; bytes: number }[] = [];
  const open: typeof terminal = [];
  const tasks: { task_id: string; bytes: number; status: TaskRecord["status"] | null }[] = [];
  const samples: string[] = [];
  const sample = (path: string) => {
    if (samples.length < 5) samples.push(JSON.stringify(relative(dir, path)));
  };
  const failed: string[] = [];
  for (const task of readdirSync(dir)) {
    const path = join(dir, task);
    try {
      const stat = lstatSync(path);
      const bytes = measureTree(path, stat, device, failed, sample, strict);
      total += bytes;
      if (stat.isDirectory()) {
        const status = ledger.getTask(task)?.status;
        tasks.push({ task_id: task, bytes, status: status ?? null });
        if (isPrunableStatus(status)) terminal.push({ task, bytes });
        if (status === "OPEN") open.push({ task, bytes });
      }
    } catch {
      failed.push(path);
    }
  }
  if (strict) {
    const current = lstatSync(dir);
    if (
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      current.mtimeMs !== identity.mtimeMs ||
      current.ctimeMs !== identity.ctimeMs
    )
      throw new Error("Runs changed during size measurement");
  }
  return { total, failed, terminal, open, samples, tasks };
}

/** Report legacy doctor size warnings without changing doctor status. */
export function runsWarning(ledger: Pick<LedgerReader, "workbenchRoot" | "getTask">, warnTotalMb = 1024) {
  try {
    return measuredRunsWarning(measureRuns(ledger), warnTotalMb);
  } catch {
    return "Cannot measure .workbench/runs safely";
  }
}

/** Derive the existing warning from a previously measured scope. */
export function measuredRunsWarning(
  { total, failed, terminal, open, samples }: ReturnType<typeof measureRuns>,
  warnTotalMb = 1024,
) {
  if (total > warnTotalMb * MiB) {
    const top = (tasks: typeof terminal) =>
      tasks
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 5)
        .map(({ task, bytes }) => task + " (" + bytes + " bytes)")
        .join(", ") || "none";
    const threshold = warnTotalMb === 1024 ? "1 GiB" : `${warnTotalMb} MiB`;
    return `.workbench/runs exceeds ${threshold} (${total} bytes). Largest terminal tasks (CLOSED, CANCELLED, ABANDONED): ${top(terminal)}. Preview: forge ledger prune --heavy-runs. Largest OPEN tasks: ${top(open)}. Heavy directory examples: ${samples.join(", ") || "none"}.`;
  }
  if (failed.length) return "Incomplete .workbench/runs size scan";
}
