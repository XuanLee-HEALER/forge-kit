import {
  completedVerificationStages,
  currentVerificationMeta,
  fullVerificationStatus,
  type FullVerificationMeta,
} from "../../verify/receipts/verification-receipt";
import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { verificationPolicy } from "../../workbench/workflow-config";
import {
  referencedEvent,
  verificationFloor,
  type BoundAbsorption,
  type ClosedEvidence,
  type VerificationProof,
} from "./absorb-evidence-bindings";
import type { EventRecord, TaskReadAccess, TaskSpecState, VerificationDepth } from "../types";

type Child = ClosedEvidence["closed_repos"][number];
type Instance = ReturnType<typeof resolveInstance>;
type Receipt = { kind?: string; status?: string; source?: string; meta?: FullVerificationMeta };

/** Require passing configured isolation, in the original child mount, before crediting the receipt. */
function verificationMeta(ev: EventRecord, child: Child, close: ClosedEvidence, closeSeq: number) {
  if (
    ev.task_id !== child.task_id ||
    ev.repo !== child.repo ||
    ev.branch !== child.branch ||
    ev.sha !== child.head_sha ||
    ev.event_type !== "EVIDENCE_CAPTURED" ||
    ev.actor !== "tool" ||
    ev.seq >= closeSeq ||
    ev.seq <= child.attachment_seq ||
    ev.seq < verificationFloor(close.evidence_floor_seq) ||
    ev.seq <= (close.freeze_seq ?? Infinity)
  )
    return;
  const receipt = JSON.parse(ev.payload_json) as Receipt;
  if (receipt.kind !== "verify" || receipt.source !== "tool") return;
  const meta = currentVerificationMeta(receipt.meta, child.task_id, close.freeze_seq);
  if (meta) return { meta, status: receipt.status ?? "" };
}

/** Restore the depth in effect when the tool recorded the evidence. */
function verificationDepthAt(ledger: TaskReadAccess, child: Child, seq: number) {
  const rows = ledger.db
    .query<{ event_type: string; payload_json: string }, [string, number]>(
      `SELECT event_type,payload_json FROM events WHERE task_id=? AND seq<?
       AND event_type IN ('TASK_OPENED','TASK_REOPENED','TASK_RETARGETED') ORDER BY seq DESC`,
    )
    .iterate(child.task_id, seq);
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as { verification_depth?: string; depth?: string };
    const depth = row.event_type === "TASK_RETARGETED" ? payload.depth : payload.verification_depth;
    if (depth === "full" || depth === "targeted") return depth;
  }
}

/** A full parent requires full depth both at execution and at the child's close. */
function depthMatches(
  ledger: TaskReadAccess,
  child: Child,
  close: ClosedEvidence,
  seq: number,
  depth: VerificationDepth,
) {
  const executed = verificationDepthAt(ledger, child, seq);
  return !!executed && (depth !== "full" || (executed === "full" && close.verification_depth === "full"));
}

/** Validate a completed, unwaived isolated receipt against the current ordered stages. */
function isIsolatedPass(meta: FullVerificationMeta, status: string, stages: string[], policy: string) {
  return (
    meta.environment === "isolated" &&
    !meta.startup_failure &&
    completedVerificationStages(meta.stages, stages) &&
    !(meta.stages as { waiver_id?: string }[]).some((stage) => stage.waiver_id) &&
    fullVerificationStatus(status, meta, stages, policy) === "pass"
  );
}

/** Prove one candidate's verification independently of review coverage. */
export function planAbsorbedVerification(
  ledger: TaskReadAccess,
  child: Child,
  close: ClosedEvidence,
  closeSeq: number,
  depth: VerificationDepth,
  newHead: string,
  sameTree: boolean,
  dir: string,
  instance: Instance | undefined,
): VerificationProof {
  const missing = (reason: string): VerificationProof => ({ inherited: false, reason });
  if (!sameTree) return missing("Git tree differs from the closed child head");
  if (!child.head_sha || close.freeze_seq === null)
    return missing("missing isolated forge verify witness at the closed child head");
  if (depth === "full" && close.verification_depth !== "full")
    return missing("closed child verification depth is below the parent requirement");
  if (!instance) return missing("current isolated verification policy is unavailable");
  const configured = resolveVerificationForRepo(instance, child.repo);
  if (!configured.stages.length)
    return missing("current isolated verification policy has no configured stages");
  let parentPolicy: string;
  let childPolicy: string;
  try {
    parentPolicy = verificationPolicy(ledger.workbenchRoot, child.repo, newHead, instance, "isolated", dir);
    childPolicy = verificationPolicy(
      ledger.workbenchRoot,
      child.repo,
      child.head_sha,
      instance,
      "isolated",
      dir,
    );
  } catch {
    return missing("could not attest the current isolated verification policy inputs");
  }
  if (childPolicy !== parentPolicy)
    return missing("isolated verification policy differs between child and parent");

  const events = ledger.db
    .query<EventRecord, [string, string, string, string, number, number]>(
      `SELECT * FROM events WHERE task_id=? AND repo=? AND branch=? AND sha=? AND seq>=? AND seq<?
      AND event_type='EVIDENCE_CAPTURED' AND actor='tool'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.kind')='verify' END
      ORDER BY seq DESC`,
    )
    .iterate(
      child.task_id,
      child.repo,
      child.branch,
      child.head_sha,
      Math.max(child.attachment_seq + 1, close.freeze_seq + 1, verificationFloor(close.evidence_floor_seq)),
      closeSeq,
    );
  let diagnostic: string | undefined;
  for (const ev of events) {
    const receipt = verificationMeta(ev, child, close, closeSeq);
    if (!receipt) continue;
    const { meta, status } = receipt;
    if (status !== "fail" && status !== "pass") continue;
    if (status === "fail" && meta.startup_failure && !meta.policy_sha256)
      return missing("latest child forge verify witness failed");
    if (meta.environment !== "isolated") {
      diagnostic ??= "child forge verify witness did not use an isolated checkout";
      continue;
    }
    if (meta.policy_sha256 !== childPolicy) {
      diagnostic ??= "isolated verification policy no longer matches the child witness";
      continue;
    }
    if (status === "fail") return missing("latest child isolated forge verify witness failed");
    if (!depthMatches(ledger, child, close, ev.seq, depth)) {
      diagnostic ??= "child verification execution depth is below the parent requirement";
      continue;
    }
    if (!isIsolatedPass(meta, status, configured.stages, childPolicy)) {
      diagnostic ??= "child isolated forge verify witness lacks successful execution of all stages";
      continue;
    }
    return {
      inherited: true,
      source: { seq: ev.seq, entry_hash: ev.entry_hash },
      policy_sha256: parentPolicy,
    };
  }
  return missing(diagnostic ?? "missing isolated forge verify witness at the closed child head");
}

/** Recheck the original source at the selected parent SHA against the current policy and depth. */
export function absorbedVerificationAt(
  ledger: TaskReadAccess,
  binding: BoundAbsorption,
  spec: TaskSpecState,
  head: string,
  depth: VerificationDepth,
  stages: string[],
  expectedPolicy: string | undefined,
): VerificationProof {
  const { proof, child, close, close_seq } = binding;
  if (head !== proof.new_head)
    return { inherited: false, reason: "parent candidate changed after absorption" };
  if (!proof.verification.inherited) return proof.verification;
  if (!expectedPolicy || proof.verification.policy_sha256 !== expectedPolicy)
    return { inherited: false, reason: "isolated verification policy changed after absorption" };
  const ev = proof.verification.source && referencedEvent(ledger, child.task_id, proof.verification.source);
  const receipt = ev && verificationMeta(ev, child, close, close_seq);
  if (!ev || !receipt || !isIsolatedPass(receipt.meta, receipt.status, stages, expectedPolicy))
    return { inherited: false, reason: "original isolated forge verify witness is unavailable" };
  if (binding.seq <= (spec.freeze_seq ?? Infinity) || !depthMatches(ledger, child, close, ev.seq, depth))
    return { inherited: false, reason: "child verification depth is below the current parent requirement" };
  return proof.verification;
}
