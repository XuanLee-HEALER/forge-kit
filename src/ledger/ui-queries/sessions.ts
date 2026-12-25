import type { Database } from "bun:sqlite";
import type { TaskRecord } from "../base/types";
export type Peer = Pick<TaskRecord, "task_id" | "created_at" | "closed_at"> & { session_id: string };
type Anchor = { task_id: string; session_id: string; event_type: string | null; role: string | null };

/** Read lifecycle and review session anchors for the requested task. */
export function readSessionAnchors(db: Database, taskId: string) {
  return db
    .query<Anchor, [string]>(`
    SELECT task_id, session_id, event_type, NULL AS role
    FROM events WHERE task_id = ?1 AND session_id IS NOT NULL
    UNION ALL
    SELECT task_id, json_extract(payload_json, '$.meta.session_id'), NULL,
           json_extract(payload_json, '$.meta.role')
    FROM events WHERE task_id = ?1 AND event_type = 'EVIDENCE_CAPTURED'
      AND CASE WHEN json_valid(payload_json)
               THEN json_extract(payload_json, '$.kind') = 'review' ELSE 0 END
  `)
    .all(taskId);
}

const sessionSources = [
  "SELECT task_id, session_id FROM events",
  `SELECT task_id, json_extract(payload_json, '$.meta.session_id') AS session_id
      FROM events WHERE event_type = 'EVIDENCE_CAPTURED'
      AND CASE WHEN json_valid(payload_json)
               THEN json_extract(payload_json, '$.kind') = 'review' ELSE 0 END`,
  "SELECT task_id, approved_session_id AS session_id FROM runbooks",
  "SELECT task_id, approved_session_id AS session_id FROM fast_track_envelopes",
  `SELECT i.task_id, b.approved_session_id AS session_id
      FROM release_items i JOIN releases USING (release_id) JOIN runbooks b USING (runbook_id)`,
  `SELECT f.task_id, b.approved_session_id AS session_id
      FROM fast_track_envelopes f JOIN runbooks b ON b.runbook_id = f.redeemed_runbook_id`,
  `SELECT f.task_id, b.approved_session_id AS session_id
      FROM fast_track_envelopes f JOIN exact_ship_envelopes USING (envelope_id)
      JOIN runbooks b USING (runbook_id)`,
];

/** Read competing task windows for event and approval sessions, in task/session order. */
export function readSessionPeers(db: Database, taskId: string) {
  return db
    .query<Peer, [string]>(`
    WITH anchors(task_id, session_id) AS (
      ${sessionSources.join("\nUNION\n")}
    )
    SELECT task_id, session_id, created_at, closed_at
    FROM anchors JOIN tasks USING (task_id)
    WHERE session_id IS NOT NULL AND task_id <> ?1
    ORDER BY task_id, session_id
  `)
    .all(taskId);
}

/** Batch session facts for registered IDs, skipping absent historical tables/columns. */
export function readRegisteredSessionTasks(
  db: Database,
  ids: string[],
): Pick<Anchor, "task_id" | "session_id">[] {
  const result: Pick<Anchor, "task_id" | "session_id">[] = [];
  const requested = JSON.stringify(ids);
  for (const source of sessionSources) {
    try {
      const facts = db
        .query<Pick<Anchor, "task_id" | "session_id">, [string]>(`
        SELECT DISTINCT a.task_id, a.session_id FROM (${source}) a
        JOIN tasks t ON t.task_id = a.task_id
        WHERE a.session_id IN (SELECT value FROM json_each(?))
      `)
        .all(requested);
      for (const fact of facts) result.push(fact);
    } catch (error) {
      if (!/no such (table|column):/.test(String(error))) throw error;
    }
  }
  return result;
}
