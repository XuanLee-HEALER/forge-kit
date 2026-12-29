import { existsSync, lstatSync, readdirSync, rmSync, type Stats } from "node:fs";
import { join } from "node:path";
import { matchesEntrySnapshot, withBoundDirectory, type RemovalPlan } from "../../shared/fs-safe-directory";
import { canonicalizeMaybePath } from "../../shared/path";
import { withImmediateTx } from "../base/transactions";
import { hasSharedRunDirectory, runDirectoryOwners } from "../maintenance/run-directory-owners";
import { isPrunableStatus, samePrunableTask } from "../base/prune-eligibility";
import { runsDirectory } from "../maintenance/runs-scan";
import type { LedgerReader } from "../base/types";

import { runsRoot, taskName } from "../../workbench/task-run-directory";

// Explicit ledger pruning removes the owner row. Clear its disposable output
// first so an interrupted prune can be retried using the same row.
export function removeTaskRunDirectory(root: string, task: string) {
  if (!taskName.test(task)) return;
  const dir = join(runsRoot(root), task);
  rmSync(dir, { recursive: true, force: true });
}

/** Snapshot disposable output without traversing symlinks or mounted directories. */
function snapshotTree(path: string, stat: Stats, device: number, plan: RemovalPlan) {
  if (stat.dev !== device) throw new Error("Cross-device task runs entry");
  plan.set(path, stat);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      snapshotTree(child, lstatSync(child), device, plan);
    }
  } else if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw new Error("Unsupported task runs entry");
  }
}

export function pruneTaskRuns(ledger: LedgerReader, days: number, apply: boolean) {
  if (!Number.isFinite(days) || days < 0) throw new Error("Invalid ledger.retention_days");
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const candidates: string[] = [];
  const deleted: string[] = [];
  const root = canonicalizeMaybePath(ledger.workbenchRoot);
  if (!existsSync(runsRoot(root))) return { cutoff, candidates, deleted };
  const dir = runsDirectory(root);
  if (!dir) return { cutoff, candidates, deleted };
  const ancestors = [root, join(root, ".workbench"), dir].map((path) => ({
    path,
    identity: lstatSync(path),
  }));
  const sameAncestors = () =>
    ancestors.every(({ path, identity }) => {
      const current = lstatSync(path, { throwIfNoEntry: false });
      return current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino;
    });
  const scan = () => {
    const aliases = runDirectoryOwners(ledger);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      const identity = lstatSync(path, { throwIfNoEntry: false });
      if (!identity?.isDirectory()) continue;
      const task = ledger.getTask(entry.name);
      if (!task || !isPrunableStatus(task.status) || !task.closed_at || task.closed_at >= cutoff) continue;
      if (hasSharedRunDirectory(dir, entry.name, aliases(entry.name), identity)) continue;
      candidates.push(entry.name);
      if (!apply) continue;
      const unchanged = () => {
        const current = lstatSync(path, { throwIfNoEntry: false });
        return sameAncestors() && current?.isDirectory() && matchesEntrySnapshot(current, identity);
      };
      if (!unchanged()) continue;
      const plan: RemovalPlan = new Map();
      snapshotTree(path, identity, ancestors[2].identity.dev, plan);
      if (!samePrunableTask(task, ledger.getTask(entry.name)) || !unchanged()) continue;
      withBoundDirectory(
        root,
        [".workbench", "runs"],
        (parent) => {
          if (!samePrunableTask(task, ledger.getTask(entry.name)) || !unchanged()) return;
          if (hasSharedRunDirectory(dir, entry.name, aliases(entry.name), identity)) return;
          parent.removeTree(entry.name, plan, () => {});
          deleted.push(entry.name);
        },
        false,
      );
    }
  };
  if (apply) withImmediateTx(ledger.db, scan);
  else scan();
  return { cutoff, candidates, deleted };
}
