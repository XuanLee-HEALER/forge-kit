import type { Database } from "bun:sqlite";
import type { EventRecord } from "../base/types";

type EndpointEvent = Pick<
  EventRecord,
  "seq" | "actor" | "repo" | "branch" | "sha" | "event_type" | "payload_json"
>;

/** Exact attachment and head receipts after both the freeze and latest attachment boundary. */
export function readEndpointEvents(
  db: Database,
  taskId: string,
  repo: string,
  branch: string,
  sha: string,
  freezeSeq: number,
) {
  return db
    .query<EndpointEvent, [string, string, string, string, number]>(
      `SELECT seq, actor, repo, branch, sha, event_type, payload_json FROM events
     WHERE task_id=? AND repo=? AND branch=? AND sha=? AND event_type='EVIDENCE_CAPTURED' AND seq > MAX(?, COALESCE((
       SELECT MAX(attached.seq) FROM events attached
       WHERE attached.task_id=events.task_id AND attached.repo=events.repo AND attached.branch=events.branch
         AND attached.event_type='REPO_ATTACHED'
     ), 0))
     ORDER BY seq`,
    )
    .all(taskId, repo, branch, sha, freezeSeq);
}
