import { accessSync, constants, lstatSync, readdirSync, type Stats } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { withBoundDirectory } from "../../shared/fs-safe-directory";
import { canonicalizeMaybePath } from "../../shared/path";
import { loadRunsCleanup } from "../../workbench/instance-runs-cleanup";
import type { LedgerReader } from "../base/types";
import {
  MiB,
  runsDirectory,
  trackReports,
  taskRules,
  type Scan,
  scanDirectory,
  recheckAncestors,
  recheckContents,
} from "./runs-scan";

/** Preview or delete disposable CLOSED-task entries using the scan's original identities. */
export function pruneHeavyRuns(ledger: LedgerReader, apply: boolean, taskIds?: string[]) {
  const selected = taskIds?.length ? new Set(taskIds) : undefined;
  if (selected) {
    const invalid: string[] = [];
    for (const taskId of selected) {
      const task = ledger.getTask(taskId);
      if (task?.status !== "CLOSED")
        invalid.push(`${JSON.stringify(taskId)} (${task?.status ?? "unknown task"})`);
    }
    if (invalid.length)
      throw new Error(`--task requires CLOSED tasks. Invalid task IDs: ${invalid.join(", ")}`);
  }

  const configuredRuns = runsDirectory(ledger.workbenchRoot);
  const config = loadRunsCleanup(ledger.workbenchRoot);
  const root = canonicalizeMaybePath(ledger.workbenchRoot);
  const dir = configuredRuns && join(root, ".workbench", "runs");
  const candidates: string[] = [],
    deleted: string[] = [],
    retained: string[] = [],
    failed: string[] = [];
  let estimated_bytes = 0,
    deleted_bytes = 0;
  if (dir) {
    const ancestors = new Map([root, dirname(dir), dir].map((path) => [path, lstatSync(path)]));
    const device = ancestors.get(dir)!.dev;
    const reports = trackReports(ledger, dir);
    reports.refresh();
    // Task IDs are ASCII and case-sensitive in the ledger. The volume may resolve aliases.
    const aliases = ledger.db.query<{ task_id: string }, [string]>(
      "SELECT task_id FROM tasks WHERE task_id = ? COLLATE NOCASE",
    );
    const hasSharedDirectory = (task: string, identity: Stats) => {
      const matchingIds = aliases.all(task);
      if (matchingIds.length < 2) return false;
      let owners = 0;
      for (const { task_id } of matchingIds) {
        const stat = task_id === task ? identity : lstatSync(join(dir, task_id), { throwIfNoEntry: false });
        if (stat?.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino) {
          owners++;
          if (owners === 2) return true;
        }
      }
      return false;
    };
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
        if (ledger.getTask(task)?.status !== "CLOSED" || !identity.isDirectory()) {
          retained.push(path);
          continue;
        }
        if (identity.dev !== device) throw new Error("Cross-device task directory");
        if (reports.entries.has(dir)) {
          retained.push(path);
          continue;
        }
        const scan: Scan = {
          taskRoot: path,
          device,
          rules: taskRules(ledger, task, config),
          reports,
          snapshots: new Map(ancestors),
          directorySizes: new Map(),
          retained,
          failed,
          candidates: [],
        };
        scan.snapshots.set(path, identity);
        scanDirectory(path, identity, scan, false, true);
        for (const item of scan.candidates) {
          candidates.push(item.path);
          estimated_bytes += item.bytes;
          if (!apply) continue;
          try {
            if (ledger.getTask(task)?.status !== "CLOSED") throw new Error("Task changed");
            recheckAncestors(root, item.path, scan.snapshots);
            accessSync(dirname(item.path), constants.W_OK | constants.X_OK);
            withBoundDirectory(
              root,
              relative(root, dirname(item.path)).split("/"),
              (parent) => {
                recheckAncestors(root, item.path, scan.snapshots);
                recheckContents(item.path, scan);
                reports.refresh();
                if (reports.protects(item.path))
                  throw new Error("Candidate now protects registered evidence");
                if (hasSharedDirectory(task, identity)) {
                  if (!retained.includes(path)) retained.push(path);
                  throw new Error("Task directory is shared");
                }
                if (ledger.getTask(task)?.status !== "CLOSED") throw new Error("Task changed");
                const onDeleted = (bytes: number) => {
                  deleted_bytes += bytes;
                };
                if (item.identity.isDirectory())
                  parent.removeTree(basename(item.path), scan.snapshots, onDeleted);
                else parent.removeFile(basename(item.path), item.identity, onDeleted);
              },
              false,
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
  const paths = (entries: string[]) => entries.map((path) => relative(root, path));
  return {
    apply,
    candidates: paths(candidates),
    retained: paths(retained),
    failed: paths(failed),
    deleted: paths(deleted),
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
): number {
  if (identity.dev !== device) throw new Error("Cross-device entry");
  if (identity.isFile()) {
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
      bytes += measureTree(child, lstatSync(child), device, failed, sample);
    } catch {
      failed.push(child);
    }
  }
  return bytes;
}

/** Measure logical file sizes across all tasks without following links or changing doctor status. */
export function runsWarning(ledger: LedgerReader, warnTotalMb = 1024) {
  try {
    const dir = runsDirectory(ledger.workbenchRoot);
    if (!dir) return;
    const device = lstatSync(dir).dev;
    let total = 0;
    const closed: { task: string; bytes: number }[] = [];
    const open: typeof closed = [];
    const samples: string[] = [];
    const sample = (path: string) => {
      if (samples.length < 5) samples.push(JSON.stringify(relative(dir, path)));
    };
    const failed: string[] = [];
    for (const task of readdirSync(dir)) {
      const path = join(dir, task);
      try {
        const stat = lstatSync(path);
        const bytes = measureTree(path, stat, device, failed, sample);
        total += bytes;
        if (stat.isDirectory()) {
          const status = ledger.getTask(task)?.status;
          if (status === "CLOSED") closed.push({ task, bytes });
          if (status === "OPEN") open.push({ task, bytes });
        }
      } catch {
        failed.push(path);
      }
    }
    if (total > warnTotalMb * MiB) {
      const top = (tasks: typeof closed) =>
        tasks
          .sort((a, b) => b.bytes - a.bytes)
          .slice(0, 5)
          .map(({ task, bytes }) => task + " (" + bytes + " bytes)")
          .join(", ") || "none";
      const threshold = warnTotalMb === 1024 ? "1 GiB" : `${warnTotalMb} MiB`;
      return `.workbench/runs exceeds ${threshold} (${total} bytes). Largest CLOSED tasks: ${top(closed)}. Preview: forge ledger prune --heavy-runs. Largest OPEN tasks: ${top(open)}. Heavy directory examples: ${samples.join(", ") || "none"}.`;
    }
    if (failed.length) return "Incomplete .workbench/runs size scan";
  } catch {
    return "Cannot measure .workbench/runs safely";
  }
}
