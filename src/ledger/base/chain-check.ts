import { computeEntryHash, type LedgerReader, type TaskRecord } from "./types";
import { ledgerDataVersion } from "./revision";

type ChainReader = Pick<LedgerReader, "db" | "getTask" | "getTaskEvents">;
type ChainResult = {
  ok: boolean;
  checked_tasks: number;
  checked_events: number;
  errors: string[];
};

/** Verify stored hashes and sequence in a consistent read transaction for CLI callers. */
export function verify(ledger: ChainReader, task_id?: string): ChainResult {
  return ledger.db.transaction(() => checkChains(ledger, task_id)).deferred();
}

/** Check task chains outside a read transaction, rejecting a concurrent ledger change. */
export function verifyMaterialized(ledger: ChainReader, task_id?: string): ChainResult {
  if (ledger.db.inTransaction) throw new Error("Chain verification requires a materialized read");
  const revision = ledgerDataVersion(ledger.db);
  const result = checkChains(ledger, task_id);
  if (revision !== ledgerDataVersion(ledger.db)) throw new Error("Ledger changed during chain verification");
  return result;
}

/** Use the reader's chain verification boundary when it owns one. */
export function verifyRead(
  ledger: ChainReader & { verify?: (task_id?: string) => ChainResult },
  task_id?: string,
): ChainResult {
  return ledger.verify ? ledger.verify(task_id) : verify(ledger, task_id);
}

/** Consume each task's event rows before hashing, sharing the exact chain validation rules. */
function checkChains(ledger: ChainReader, task_id?: string): ChainResult {
  const task = task_id ? ledger.getTask(task_id) : null;
  if (task_id && !task) {
    return {
      ok: false,
      checked_tasks: 0,
      checked_events: 0,
      errors: [`Task not found: ${task_id}`],
    };
  }
  const tasks = task
    ? [task]
    : ledger.db
        .query<Pick<TaskRecord, "task_id" | "tip_hash">, []>(
          "SELECT task_id, tip_hash FROM tasks ORDER BY created_at ASC",
        )
        .all();

  const errors: string[] = [];
  let checkedEvents = 0;

  for (const task of tasks) {
    const events = ledger.getTaskEvents(task.task_id);
    if (events.length === 0) {
      errors.push(`Task ${task.task_id} has zero events`);
      continue;
    }
    let expectedPrev = "GENESIS";
    let expectedSeq = 1;
    for (const ev of events) {
      checkedEvents++;
      if (ev.seq !== expectedSeq) {
        errors.push(`Task ${task.task_id} seq gap: expected ${expectedSeq}, got ${ev.seq}`);
      }
      if (ev.prev_hash !== expectedPrev) {
        errors.push(`Task ${task.task_id} seq ${ev.seq} prev_hash mismatch`);
      }
      const recomputed = computeEntryHash({
        prev_hash: ev.prev_hash,
        task_id: ev.task_id,
        seq: ev.seq,
        ts: ev.ts,
        event_type: ev.event_type,
        actor: ev.actor,
        session_id: ev.session_id,
        tool_use_id: ev.tool_use_id,
        repo: ev.repo,
        branch: ev.branch,
        sha: ev.sha,
        payload_json: ev.payload_json,
      });
      if (recomputed !== ev.entry_hash) {
        errors.push(
          `Task ${task.task_id} seq ${ev.seq} entry_hash tampered (expected ${recomputed.slice(0, 12)}, stored ${ev.entry_hash.slice(0, 12)})`,
        );
      }
      expectedPrev = ev.entry_hash;
      expectedSeq++;
    }
    if (task.tip_hash !== expectedPrev) {
      errors.push(`Task ${task.task_id} tip_hash does not match latest event`);
    }
  }

  return {
    ok: errors.length === 0,
    checked_tasks: tasks.length,
    checked_events: checkedEvents,
    errors,
  };
}
