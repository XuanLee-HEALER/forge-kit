import { writeMemory } from "./memory-file";
import { taskMemory } from "./memory";
import type { MemoryChange } from "../base/memory-events";
import { bindMemoryPublisher } from "../base/transactions";
import type { LedgerReader } from "../base/types";

/** Project committed changes in a read snapshot, then write each available cache independently. */
export function bindMemoryRefresh(
  ledger: LedgerReader,
  onFailure: (stage: "projection" | "write") => void,
): void {
  const { db, workbenchRoot } = ledger;
  bindMemoryPublisher(db, (changes) => {
    let snapshot: ReturnType<typeof projectChanges>;
    try {
      snapshot = db.transaction(() => projectChanges(ledger, changes)).deferred();
    } catch {
      onFailure("projection");
      return;
    }
    if (snapshot.incomplete) onFailure("projection");
    for (const [id, markdown] of snapshot.files) {
      try {
        writeMemory(workbenchRoot, id, markdown);
      } catch {
        onFailure("write");
      }
    }
  });
}

function projectChanges(ledger: LedgerReader, changes: MemoryChange[]) {
  const ids = new Set<string>();
  for (const { taskId, includeParent, childId } of changes) {
    ids.add(taskId);
    if (childId) ids.add(childId);
    if (includeParent) {
      const parent = ledger.getTask(taskId)?.parent_task_id;
      if (parent) ids.add(parent);
    }
  }
  const files = new Map<string, string>();
  let incomplete = false;
  for (const id of ids) {
    try {
      files.set(id, taskMemory(ledger, id).markdown);
    } catch {
      incomplete = true;
    }
  }
  return { files, incomplete };
}
