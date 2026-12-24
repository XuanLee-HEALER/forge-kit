import { isOid } from "../../git/git";
import { isFullPushRef } from "../../git/push-refs";
import type { TaskQueryReader } from "../base/read-queries";
import type { TaskRepoRecord } from "../base/types";

type PushEvent = { actor: string; repo: string | null; branch: string | null; sha: string | null };
type PushPayload = {
  source?: unknown;
  kind?: unknown;
  status?: unknown;
  meta?: { remote?: unknown; remote_ref?: unknown; remote_oid?: unknown; pushed_head?: unknown };
};

/** Classify tool push evidence by its explicit provenance, independent of Git and receipt validity. */
export function isToolPushEvidence(payload: Pick<PushPayload, "kind" | "source">, actor: string): boolean {
  return actor === "tool" && payload?.source === "tool" && payload.kind === "push";
}

/** Recognize a push-sync receipt only for the exact repository, branch and revision it attests. */
export function matchesPushReceipt(
  dir: string,
  event: PushEvent,
  payload: PushPayload,
  repo: string,
  branch: string,
  head: string,
): boolean {
  const meta = payload?.meta;
  return (
    isToolPushEvidence(payload, event.actor) &&
    event.repo === repo &&
    event.branch === branch &&
    event.sha === head &&
    payload.status === "pass" &&
    meta?.remote === "origin" &&
    meta.pushed_head === head &&
    isOid(head) &&
    typeof meta.remote_oid === "string" &&
    isOid(meta.remote_oid) &&
    isFullPushRef(dir, meta.remote_ref)
  );
}

/** Read only tool receipts bound to the candidate attachment and commit. */
export function hasPushReceipt(
  ledger: TaskQueryReader,
  row: TaskRepoRecord,
  head: string,
  dir: string,
): boolean {
  const events = ledger.db
    .query<PushEvent & { payload_json: string }, [string, string, string, string]>(
      `SELECT actor, repo, branch, sha, payload_json FROM events
       WHERE task_id = ? AND repo = ? AND branch = ? AND sha = ?
         AND event_type = 'EVIDENCE_CAPTURED' AND actor = 'tool'`,
    )
    .all(row.task_id, row.repo, row.branch, head);
  return events.some((event) => {
    try {
      return matchesPushReceipt(dir, event, JSON.parse(event.payload_json), row.repo, row.branch, head);
    } catch {
      return false;
    }
  });
}
