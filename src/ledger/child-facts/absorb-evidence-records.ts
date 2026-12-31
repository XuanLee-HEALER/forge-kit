import type {
  EventRecord,
  TaskReadAccess,
  TaskRepoRecord,
  TaskSpecState,
  VerificationDepth,
} from "../base/types";

type Attachment = Pick<TaskRepoRecord, "task_id" | "repo" | "branch" | "base_sha">;

export interface SourceReference {
  seq: number;
  entry_hash: string;
}

export interface LockedTestUpdate {
  path: string;
  old_sha256: string;
  new_sha256: string;
  old_blob: string;
  new_blob: string;
  mode: string;
}

export interface ClosedEvidence {
  closed_repos: (TaskRepoRecord & { attachment_seq: number })[];
  freeze_seq: number | null;
  verification_depth: VerificationDepth;
  evidence_floor_seq: TaskSpecState["evidence_floor_seq"];
  review_floor_seq?: TaskSpecState["review_floor_seq"];
  force_incomplete?: boolean;
}

/** Identify the current mount lifetime. Reattaching an active branch can update its recorded head. */
export function attachmentGeneration(
  ledger: Pick<TaskReadAccess, "db">,
  attachment: Attachment,
  before = Infinity,
) {
  const rows = ledger.db
    .query<{ seq: number; event_type: string }, [string, string, string, number]>(
      `SELECT seq, event_type FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?)
      AND branch=? AND seq<? AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') ORDER BY seq DESC`,
    )
    .iterate(attachment.task_id, attachment.repo, attachment.branch, before);
  let first: number | null = null;
  for (const row of rows) {
    if (row.event_type === "REPO_DETACHED") break;
    first = row.seq;
  }
  return first;
}

/** Resolve a hash-bound event from its originating task without replaying unrelated task streams. */
export function referencedEvent(ledger: Pick<TaskReadAccess, "db">, task: string, ref: SourceReference) {
  return ledger.db
    .query<EventRecord, [string, number, string]>(
      "SELECT * FROM events WHERE task_id=? AND seq=? AND entry_hash=?",
    )
    .get(task, ref.seq, ref.entry_hash);
}
