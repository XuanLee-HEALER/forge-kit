import { computeEntryHash, type LedgerReader, type TaskRecord } from "./types";

/** Verify stored hashes and sequence for one task or all tasks in a consistent read transaction. */
export function verify(
  ledger: Pick<LedgerReader, "db" | "getTask" | "getTaskEvents">,
  task_id?: string,
): {
  ok: boolean;
  checked_tasks: number;
  checked_events: number;
  errors: string[];
} {
  // Consistent read snapshot prevents false tip mismatch during concurrent writes.
  return ledger.db
    .transaction(() => {
      if (task_id && !ledger.getTask(task_id)) {
        return {
          ok: false,
          checked_tasks: 0,
          checked_events: 0,
          errors: [`Task not found: ${task_id}`],
        };
      }
      const tasks = task_id
        ? [ledger.getTask(task_id)!]
        : (ledger.db.query("SELECT * FROM tasks ORDER BY created_at ASC").all() as TaskRecord[]);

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
    })
    .deferred();
}
