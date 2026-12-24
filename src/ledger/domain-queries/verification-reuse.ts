import type { Database } from "bun:sqlite";

/** Iterate receipts and invalidating failures newest first, preserving lazy consumption. */
export function verificationReuseEvents(
  db: Database,
  taskId: string,
  repo: string,
  branch: string,
  head: string,
  minimumSeq: number,
) {
  return db
    .query<{ seq: number; actor: string; payload_json: string }, [string, string, string, string, number]>(
      `SELECT seq, actor, payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=? AND branch=? AND sha=? AND seq>=?
     AND event_type='EVIDENCE_CAPTURED'
     AND (json_extract(payload_json,'$.kind')='verify' OR
       (json_extract(payload_json,'$.kind') IN ('lint','test','build','hurl') AND json_extract(payload_json,'$.status')='fail'))
     ORDER BY seq DESC`,
    )
    .iterate(taskId, repo, branch, head, minimumSeq);
}
