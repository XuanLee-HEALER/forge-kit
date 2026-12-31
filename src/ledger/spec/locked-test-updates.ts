import { isOid } from "../../git/git";
import {
  attachmentGeneration,
  referencedEvent,
  type ClosedEvidence,
  type LockedTestUpdate,
} from "../child-facts/absorb-evidence-records";
import type { EventRecord, TaskReadAccess } from "../base/types";

export interface LockedTestBaseline {
  files: Record<string, string> | undefined;
  modes: Record<string, string> | undefined;
  blobs: Record<string, string>;
  tracked: Record<string, string>;
}

interface LockUpdateResult {
  repo: string;
  branch: string;
  base_sha: string;
  old_head: string;
  new_head: string;
  child_base: string;
  child_head: string;
  child_branch: string;
  is_new: boolean;
  parent_attachment_seq: number;
  locked_test_updates?: LockedTestUpdate[];
}

export interface AbsorbedLockUpdates {
  child_id: string;
  close_seq: number;
  close_hash: string;
  results?: LockUpdateResult[];
}

/** A lock can carry forward only the original regular-file mode. */
export function regularTestMode(mode: string) {
  return mode === "100644" || mode === "100755";
}

const sha256 = /^[a-f0-9]{64}$/;

type Attachment = { task_id: string; repo: string; branch: string; base_sha: string | null };

/** Use persisted repo IDs for archived mounts. Each detach ends its preceding generation. */
function recordedAttachmentGeneration(
  ledger: Pick<TaskReadAccess, "db" | "getTask">,
  attachment: Attachment,
  before: number,
) {
  const events = ledger.db
    .query<{ seq: number; event_type: string }, [string, string, string, number]>(
      `SELECT seq, event_type FROM events
       WHERE task_id=? AND repo=? AND branch=? AND seq<?
         AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') ORDER BY seq DESC`,
    )
    .iterate(attachment.task_id, attachment.repo, attachment.branch, before);
  let generation: number | null = null;
  for (const event of events) {
    if (event.event_type === "REPO_DETACHED") break;
    generation = event.seq;
  }
  return generation;
}

/** Bind recorded updates to the unchanged mount generation and the child's normal closure. */
function boundUpdate(
  ledger: Pick<TaskReadAccess, "db" | "getTask">,
  taskId: string,
  seq: number,
  before: number,
  proof: LockUpdateResult,
  childId: string,
  close: ClosedEvidence,
  closeSeq: number,
  repoIdentity: "live" | "recorded",
) {
  const { repo, branch, base_sha } = proof;
  if (
    typeof repo !== "string" ||
    typeof branch !== "string" ||
    !isOid(base_sha) ||
    !isOid(proof.old_head) ||
    !isOid(proof.new_head) ||
    proof.old_head === proof.new_head ||
    proof.is_new !== false
  )
    return false;
  const mount = { task_id: taskId, repo, branch, base_sha };
  const readGeneration = repoIdentity === "recorded" ? recordedAttachmentGeneration : attachmentGeneration;
  const generation = readGeneration(ledger, mount, seq);
  if (
    generation === null ||
    generation !== proof.parent_attachment_seq ||
    generation !== readGeneration(ledger, mount, before)
  )
    return false;
  const repoColumn = repoIdentity === "recorded" ? "repo" : "canonical_repo(repo)";
  const parentAttachment = ledger.db
    .query<{ base_sha: string | null }, [string, string, string, number]>(
      `SELECT json_extract(payload_json, '$.base_sha') AS base_sha FROM events
       WHERE task_id=? AND ${repoColumn}=? AND branch=? AND seq<? AND event_type='REPO_ATTACHED'
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(taskId, repo, branch, seq);
  if (parentAttachment?.base_sha !== base_sha) return false;
  const child = close.closed_repos.find(
    (row) =>
      row.task_id === childId &&
      row.repo === repo &&
      row.branch === proof.child_branch &&
      row.base_sha === proof.child_base &&
      row.head_sha === proof.child_head,
  );
  return child && child.attachment_seq === readGeneration(ledger, child, closeSeq);
}

/** Apply each bound repo result atomically to its previous effective values. */
export function applyLockedTestUpdates(
  ledger: Pick<TaskReadAccess, "db" | "getTask">,
  taskId: string,
  event: Pick<EventRecord, "id" | "seq">,
  before: number,
  payload: AbsorbedLockUpdates,
  baseline: LockedTestBaseline,
  repoIdentity: "live" | "recorded" = "live",
): LockedTestBaseline {
  if (!baseline.files || !Array.isArray(payload.results)) return baseline;
  const results = payload.results.filter(
    (row) => Array.isArray(row?.locked_test_updates) && row.locked_test_updates.length > 0,
  );
  if (!results.length) return baseline;
  const closeEvent = referencedEvent(ledger, payload.child_id, {
    seq: payload.close_seq,
    entry_hash: payload.close_hash,
  });
  if (
    closeEvent?.event_type !== "TASK_CLOSED" ||
    closeEvent.id >= event.id ||
    ledger.getTask(payload.child_id)?.parent_task_id !== taskId
  )
    return baseline;
  const close = JSON.parse(closeEvent.payload_json) as ClosedEvidence & { force_incomplete?: boolean };
  if (close.force_incomplete || !close.freeze_seq || !Array.isArray(close.closed_repos)) return baseline;

  const files = { ...baseline.files };
  const tracked = { ...baseline.tracked };
  const blobs = { ...baseline.blobs };
  const modes = { ...baseline.modes };
  for (const proof of results) {
    if (
      !boundUpdate(
        ledger,
        taskId,
        event.seq,
        before,
        proof,
        payload.child_id,
        close,
        payload.close_seq,
        repoIdentity,
      )
    )
      continue;
    const seen = new Set<string>();
    const updates = proof.locked_test_updates!;
    const valid = updates.every((update) => {
      if (!update || typeof update.path !== "string") return false;
      const { path, old_sha256, new_sha256, old_blob, new_blob, mode } = update;
      const relative = path.slice(proof.repo.length + 1);
      if (
        !path.startsWith(proof.repo + "/") ||
        relative.split("/").some((part) => !part || part === "." || part === "..") ||
        seen.has(path) ||
        !Object.hasOwn(files, path) ||
        files[path] !== old_sha256 ||
        typeof old_sha256 !== "string" ||
        !sha256.test(old_sha256) ||
        typeof new_sha256 !== "string" ||
        !sha256.test(new_sha256) ||
        typeof old_blob !== "string" ||
        !isOid(old_blob) ||
        typeof new_blob !== "string" ||
        !isOid(new_blob) ||
        old_blob === new_blob ||
        !regularTestMode(mode) ||
        (modes[path] !== undefined && modes[path] !== mode) ||
        (Object.hasOwn(blobs, path) && blobs[path] !== old_blob) ||
        (Object.hasOwn(tracked, path) && tracked[path] !== old_blob)
      )
        return false;
      seen.add(path);
      return true;
    });
    if (!valid) continue;
    for (const { path, new_sha256, new_blob, mode } of updates) {
      files[path] = new_sha256;
      blobs[path] = new_blob;
      modes[path] = mode;
      if (Object.hasOwn(tracked, path)) tracked[path] = new_blob;
    }
  }
  return { files, blobs, modes, tracked };
}
