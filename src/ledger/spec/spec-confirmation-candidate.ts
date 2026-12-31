import { sha256Hex } from "../../shared/hash";
import { specApprovalFacts } from "../base/approval-facts";
import type { TaskReadAccess } from "../base/types";
import { assumptionsGateEnabled, readSpecAssumptions } from "./spec-assumptions";
import { latestSpecConfirmation, specReconfirmationTarget } from "./spec-confirmation";
import { readInitialSsot } from "./spec-documents";
import { getSpecState, readFrozenPayload } from "./spec-state";

/** Resolve a confirmation target and its native approval facts from the current task snapshot. */
export function specConfirmationCandidate(ledger: TaskReadAccess, taskId: string) {
  const task = ledger.getTask(taskId);
  if (!task) throw new Error("Task not found: " + taskId);
  if (task.status !== "OPEN")
    throw new Error("Spec confirmation requires an OPEN, unfrozen full task: " + taskId);
  const spec = getSpecState(ledger, taskId, { metadataOnly: true });
  if (task.verification_depth === "targeted" && !spec.files?.ssot)
    throw new Error("Spec confirmation requires an OPEN, unfrozen full task: " + taskId);
  const target = specReconfirmationTarget(ledger, taskId, spec);
  const requirementSeq = target?.seq;
  if (spec.freeze_seq !== null) {
    if (!spec.spec_dir || !spec.files?.ssot)
      throw new Error("Spec confirmation requires a full specification: " + taskId);
    if (requirementSeq === undefined)
      throw new Error("Frozen spec confirmation requires a requirement or invariant amendment: " + taskId);
  }
  const doc = readInitialSsot(ledger, taskId, target?.specDir ?? spec.spec_dir ?? undefined);
  if (assumptionsGateEnabled(ledger, taskId)) readSpecAssumptions(doc.bytes, doc.docPath);
  else if (requirementSeq !== undefined) readSpecAssumptions(doc.bytes, doc.docPath, true);
  const docSha256 = sha256Hex(doc.bytes);
  const confirmation = latestSpecConfirmation(ledger, taskId);
  const confirmed =
    confirmation !== null &&
    (requirementSeq === undefined || confirmation.seq > requirementSeq) &&
    confirmation.payload.spec_dir === doc.relDir &&
    confirmation.payload.doc_path === doc.docPath &&
    confirmation.payload.doc_sha256 === docSha256;
  if (requirementSeq !== undefined && spec.freeze_seq !== null && requirementSeq < spec.freeze_seq) {
    if (confirmed)
      throw new Error("Current SSOT has already been confirmed for this requirement amendment: " + taskId);
    if (spec.hashes?.ssot !== docSha256 || spec.files?.ssot !== doc.docPath)
      throw new Error("Current SSOT differs from the refrozen requirement: " + taskId);
    // The first freeze after this requirement binds its supplemental approval to that SSOT.
    // Later lock-only or same-content freezes retain the opportunity to confirm it.
    const firstRefreeze = ledger.db
      .query<{ payload_json: string }, [string, number]>(
        "SELECT payload_json FROM events WHERE task_id=? AND event_type='SPEC_FROZEN' AND seq>? ORDER BY seq LIMIT 1",
      )
      .get(taskId, requirementSeq);
    const requirementSnapshot = firstRefreeze
      ? readFrozenPayload(ledger.workbenchRoot, firstRefreeze.payload_json)
      : null;
    if (
      requirementSnapshot?.spec_dir !== doc.relDir ||
      requirementSnapshot.files?.ssot !== doc.docPath ||
      requirementSnapshot.hashes?.ssot !== docSha256
    )
      throw new Error("Current SSOT differs from the refrozen requirement: " + taskId);
  }
  return {
    ...doc,
    docSha256,
    pending: !confirmed,
    facts: {
      ...specApprovalFacts(task, doc.docPath, doc.relDir, docSha256),
      ...(requirementSeq !== undefined && { requirement_seq: requirementSeq, freeze_seq: spec.freeze_seq }),
    },
  };
}
