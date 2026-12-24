import { isOid } from "../../git/git";
import { attachmentGeneration } from "../absorb-facts/absorb-evidence-bindings";
import { getSpecState } from "../spec/spec-state";
import type { LedgerReader, TaskRecord, TaskRepoRecord } from "../base/types";

/** Bind the exact revisions that passed normal close or release checks to their current evidence context. */
export function childCloseSnapshot(ledger: LedgerReader, task: TaskRecord, verified: TaskRepoRecord[]) {
  const { freeze_seq, evidence_floor_seq, review_floor_seq } = getSpecState(ledger, task.task_id, {
    metadataOnly: true,
  });
  const closed_repos = verified.map((row) => {
    const attachment_seq = attachmentGeneration(ledger, row);
    if (
      attachment_seq === null ||
      !row.base_sha ||
      !row.head_sha ||
      !isOid(row.base_sha) ||
      !isOid(row.head_sha)
    )
      throw new Error("Cannot bind child closure to verified attachment " + row.repo + ":" + row.branch);
    return { ...row, attachment_seq };
  });
  return {
    closed_repos,
    freeze_seq,
    evidence_floor_seq,
    review_floor_seq,
    verification_depth: task.verification_depth,
  };
}
