import type { Database } from "bun:sqlite";
import type { TaskRecord } from "../base/types";

/** Test whether the ledger contains any active child tasks on schemas with parent links. */
export function hasActiveChildTasks(db: Database): boolean {
  return !!db
    .query("SELECT 1 FROM tasks WHERE parent_task_id IS NOT NULL AND status IN ('OPEN','HANDED_OFF') LIMIT 1")
    .get();
}

/** Return terminal audit candidates associated with a session, newest terminal activity first. */
export function associatedAuditTasks(db: Database, session: string, limit: number) {
  return db
    .query<{ task_id: string }, [string, number]>(`
      SELECT task_id FROM tasks t
      WHERE status IN ('CLOSED', 'HANDED_OFF')
        AND (
          EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.task_id AND e.session_id = ?1)
          OR EXISTS (
            SELECT 1 FROM fast_track_envelopes f WHERE f.task_id = t.task_id AND f.approved_session_id = ?1
          )
          OR EXISTS (
            SELECT 1 FROM runbooks b WHERE b.approved_session_id = ?1 AND (
              b.task_id = t.task_id
              OR b.runbook_id IN (
                SELECT r.runbook_id FROM releases r JOIN release_items i USING(release_id)
                WHERE i.task_id = t.task_id
              )
              OR b.runbook_id IN (
                SELECT f.redeemed_runbook_id FROM fast_track_envelopes f WHERE f.task_id = t.task_id
              )
              OR b.runbook_id IN (
                SELECT x.runbook_id FROM exact_ship_envelopes x JOIN fast_track_envelopes f USING(envelope_id)
                WHERE f.task_id = t.task_id
              )
            )
          )
        )
      ORDER BY COALESCE(t.closed_at, t.updated_at) DESC, task_id LIMIT ?2
    `)
    .all(session, limit);
}

/** Return bounded recent terminal audit owners regardless of session association. */
export function recentAuditTasks(db: Database, limit: number) {
  return db
    .query<{ task_id: string }, [number]>(`
            SELECT task_id FROM tasks WHERE status IN ('CLOSED', 'HANDED_OFF')
            ORDER BY COALESCE(closed_at, updated_at) DESC, task_id LIMIT ?
          `)
    .all(limit);
}

/** Return active tasks with a session association flag in update order. */
export function activeMemoryTasks(db: Database, session: string | null) {
  return db
    .query<TaskRecord & { session_match: number }, [string | null]>(
      `SELECT t.*, EXISTS (
         SELECT 1 FROM events e WHERE e.task_id=t.task_id AND e.session_id=?
       ) AS session_match FROM tasks t
       WHERE t.status IN ('OPEN', 'HANDED_OFF')
       ORDER BY t.updated_at DESC, t.task_id`,
    )
    .all(session);
}
