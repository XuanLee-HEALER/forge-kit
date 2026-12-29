import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { taskName } from "../../workbench/task-run-directory";
import type { LedgerReader } from "../base/types";

/** Index the ASCII, case-sensitive task IDs once while the ledger's write lock keeps them stable. */
export function runDirectoryOwners(ledger: LedgerReader) {
  const groups = new Map<string, string[]>();
  for (const { task_id } of ledger.db.query<{ task_id: string }, []>("SELECT task_id FROM tasks").iterate()) {
    if (!taskName.test(task_id)) continue;
    const key = task_id.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(task_id);
    else groups.set(key, [task_id]);
  }
  return (task: string) => groups.get(task.toLowerCase()) ?? [];
}

/** Only refuse case variants that resolve to the same physical directory on this volume. */
export function hasSharedRunDirectory(dir: string, task: string, aliases: string[], identity?: Stats) {
  if (aliases.length < 2) return false;
  const current = identity ?? lstatSync(join(dir, task), { throwIfNoEntry: false });
  if (!current?.isDirectory()) return false;
  let owners = 0;
  for (const id of aliases) {
    const stat = id === task ? current : lstatSync(join(dir, id), { throwIfNoEntry: false });
    if (stat?.isDirectory() && stat.dev === current.dev && stat.ino === current.ino) {
      owners++;
      if (owners === 2) return true;
    }
  }
  return false;
}
