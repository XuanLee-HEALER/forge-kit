import {
  fullReceiptStillValid,
  incrementalReceiptVerifier,
} from "../domain-queries/incremental-verification";
import { verificationRetries } from "../../verification-contracts/verification-retries";
import { withObjectReader } from "../../git/range-objects";
import {
  hasConditionalVerificationStages,
  type VerificationSelection,
} from "../../verification-contracts/stage-selection";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  hasVerificationSelection,
  verificationReceiptStages,
  type VerificationExpectation,
  type VerificationStageResult,
  type FullVerificationMeta,
} from "../../verification-contracts/verification-receipt";
import {
  resolveVerificationForRepo,
  type resolveInstance,
  type VerificationEnvironment,
} from "../../workbench/instance";
import { verificationPolicy } from "../../workflow/workflow-config";
import {
  verificationFloor,
  type BoundAbsorption,
  type ClosedEvidence,
  type SourceReference,
  type VerificationProof,
  type VerificationWaiverReference,
} from "./absorb-evidence-bindings";
import {
  listWaivers,
  matchesWaiverBinding,
  priorTargetedTestReceipt,
  waiverIdPattern,
  waiverReferenceValid,
} from "../review-facts/baseline-waivers-read";
import {
  canonicalJson,
  type EventRecord,
  type TaskReadAccess,
  type TaskSpecState,
  type VerificationDepth,
} from "../base/types";

type Child = ClosedEvidence["closed_repos"][number];
type Instance = ReturnType<typeof resolveInstance>;
type Receipt = { kind?: string; status?: string; source?: string; meta?: FullVerificationMeta };

/** Select the formal full receipt only within the closed child attachment and freeze. */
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
  if (meta && meta.verification_profile === undefined) return { meta, status: receipt.status ?? "" };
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

const missing = (reason: string): VerificationProof => ({ inherited: false, reason });

/** Check both candidates with the actual receipt environment and the current repository configuration. */
export function matchingAbsorptionPolicy(
  root: string,
  child: Child,
  newHead: string,
  dir: string,
  instance: Instance | undefined,
  environment: string | undefined,
) {
  if (!instance || !child.head_sha) return;
  const configured = resolveVerificationForRepo(instance, child.repo);
  if (!configured.stages.length || (environment !== "isolated" && environment !== configured.environment))
    return;
  if (child.head_sha !== newHead && configured.stages.some((id) => instance.stages.get(id)?.value.always))
    return;
  const childPolicy = verificationPolicy(root, child.repo, child.head_sha, instance, environment, dir);
  const parentPolicy =
    child.head_sha === newHead
      ? childPolicy
      : verificationPolicy(root, child.repo, newHead, instance, environment, dir);
  if (childPolicy === parentPolicy) return parentPolicy;
}

/** Revalidate every waived stage without admitting a receipt that the tool recorded as failed. */
function passingWaivers(
  ledger: TaskReadAccess,
  child: Child,
  close: ClosedEvidence,
  closeSeq: number,
  ev: EventRecord,
  meta: FullVerificationMeta,
  stages: string[],
  policy: string,
  getWaivers: () => ReturnType<typeof listWaivers>,
  expectation: VerificationExpectation,
) {
  if (
    meta.startup_failure ||
    !Array.isArray(meta.stages) ||
    meta.stages.some(
      (stage) =>
        stage?.waiver_id !== undefined && (!waiverIdPattern.test(stage.waiver_id) || stage.exit_code === 0),
    )
  )
    return;
  const binding = {
    task_id: child.task_id,
    repo: child.repo,
    branch: child.branch,
    head: ev.sha!,
    freeze_seq: close.freeze_seq,
  };
  const references: VerificationWaiverReference[] = [];
  let targeted: number | undefined;
  function acceptsWaiver(result: VerificationStageResult) {
    const waiver = waiverReferenceValid(getWaivers(), binding, result, ev.seq, meta);
    const approvalSeq = waiver?.approval_seq;
    if (!waiver || !approvalSeq || !matchesWaiverBinding(waiver, binding)) return false;
    const approval = ledger.db
      .query<Pick<EventRecord, "session_id">, [string, number, string, string, string]>(
        `SELECT session_id FROM events WHERE task_id=? AND seq=? AND repo=? AND branch=? AND sha=?
         AND event_type='BASELINE_WAIVER_APPROVED' AND actor='human'`,
      )
      .get(child.task_id, approvalSeq, child.repo, child.branch, binding.head);
    if (
      !approval?.session_id ||
      approvalSeq <= child.attachment_seq ||
      approvalSeq <= (close.freeze_seq ?? Infinity)
    )
      return false;
    targeted ??= priorTargetedTestReceipt(
      ledger,
      binding,
      ev.seq,
      Math.max(close.evidence_floor_seq.test, child.attachment_seq + 1),
      closeSeq,
    );
    if (targeted === undefined || targeted !== result.targeted_seq) return false;
    references.push({
      stage_id: result.stage,
      waiver_id: waiver.waiver_id,
      waiver_approval_seq: approvalSeq,
      targeted_seq: targeted,
    });
    return true;
  }
  if (fullVerificationStatus("pass", meta, stages, policy, acceptsWaiver, expectation) === "pass")
    return references;
}

/** Select a current receipt, or recheck a legacy isolated source while honoring newer failures. */
export function planAbsorbedVerification(
  ledger: TaskReadAccess,
  child: Child,
  close: ClosedEvidence,
  closeSeq: number,
  depth: VerificationDepth,
  parentBase: string,
  newHead: string,
  sameTree: boolean,
  dir: string,
  instance: Instance | undefined,
  legacySource?: SourceReference,
): VerificationProof {
  if (!sameTree) return missing("Git tree differs from the closed child head");
  const configured = instance && resolveVerificationForRepo(instance, child.repo);
  const isolated = configured?.environment !== "worktree" ? "isolated " : "";
  const absent = `missing ${isolated}forge verify witness at the closed child head`;
  if (!child.head_sha || close.freeze_seq === null || close.force_incomplete) return missing(absent);
  if (depth === "full" && close.verification_depth !== "full")
    return missing("closed child verification depth is below the parent requirement");
  if (!instance || !configured) return missing("current isolated verification policy is unavailable");
  if (!configured.stages.length)
    return missing(`current ${isolated}verification policy has no configured stages`);

  const { head_sha: childHead, base_sha: childBase } = child;
  const { stages } = configured;
  if (childHead !== newHead && stages.some((id) => instance.stages.get(id)?.value.always))
    return missing("always verification stages require execution at the parent candidate");
  const conditional = hasConditionalVerificationStages(instance, stages);
  let childChoice: VerificationSelection | null | undefined;
  let parentChoice: VerificationSelection | null | undefined;
  const selectionAt = (base: string, head: string, meta: FullVerificationMeta) => {
    try {
      return verificationSelection(dir, base, head, instance, stages, undefined, {
        root: ledger.workbenchRoot,
        repo: child.repo,
        settings: configured,
        version: meta.selection_version === 2 ? 2 : 1,
        environment: meta.environment,
      }).receipt;
    } catch {
      return null;
    }
  };
  // The persisted child receipt must bind the independently computed inputs on both sides.
  const boundSelection = (meta: FullVerificationMeta) => {
    if (meta.base_sha !== parentBase || childBase !== parentBase) return;
    if (childChoice === undefined) childChoice = selectionAt(childBase, childHead, meta);
    if (!childChoice || meta.changed_files_sha256 !== childChoice.changed_files_sha256) return;
    if (parentChoice === undefined)
      parentChoice = childHead === newHead ? childChoice : selectionAt(parentBase, newHead, meta);
    if (parentChoice?.changed_files_sha256 === meta.changed_files_sha256) return childChoice;
  };

  const policies = new Map<VerificationEnvironment, string | undefined>();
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
  let waivers: ReturnType<typeof listWaivers> | undefined;
  const getWaivers = () => (waivers ??= listWaivers(ledger, { task: child.task_id }));
  let diagnostic: string | undefined;
  let newerPass = false;
  for (const ev of events) {
    if (legacySource && ev.seq < legacySource.seq) break;
    const receipt = verificationMeta(ev, child, close, closeSeq);
    if (!receipt) continue;
    const { meta, status } = receipt;
    if (meta.narrowed_stages !== undefined)
      return missing("child verification narrowing cannot transfer across tasks");
    childChoice = undefined;
    parentChoice = undefined;
    if (status !== "fail" && status !== "pass") continue;
    if (status === "fail" && meta.startup_failure && !meta.policy_sha256) {
      if (!newerPass) return missing("latest child forge verify witness failed");
      continue;
    }
    const environment = meta.environment;
    if (environment !== "isolated" && environment !== configured.environment) {
      diagnostic ??= isolated
        ? "child forge verify witness did not use an isolated checkout"
        : "child forge verify witness did not use an eligible checkout";
      continue;
    }
    if (!policies.has(environment)) {
      try {
        policies.set(
          environment,
          matchingAbsorptionPolicy(ledger.workbenchRoot, child, newHead, dir, instance, environment),
        );
      } catch {
        diagnostic ??= `could not attest the current ${isolated}verification policy inputs`;
        policies.set(environment, undefined);
      }
    }
    const policy = policies.get(environment);
    if (!policy) {
      diagnostic ??= `${isolated}verification policy differs between child and parent`;
      continue;
    }
    if (meta.policy_sha256 !== policy) {
      diagnostic ??= `${isolated}verification policy no longer matches the child witness`;
      continue;
    }
    if (status === "fail") {
      if (!newerPass) return missing(`latest child ${isolated}forge verify witness failed`);
      continue;
    }
    if (!depthMatches(ledger, child, close, ev.seq, depth)) {
      diagnostic ??= "child verification execution depth is below the parent requirement";
      continue;
    }
    const parentExpectation = {
      conditional,
      retries: verificationRetries(instance.stages),
      selection: hasVerificationSelection(meta) ? boundSelection(meta) : undefined,
    };
    if (hasVerificationSelection(meta) && childChoice === undefined)
      childChoice = childBase ? selectionAt(childBase, childHead, meta) : null;
    const childExpectation = {
      conditional,
      selection: childChoice ?? undefined,
      retries: verificationRetries(instance.stages),
      dependencies: new Map([...instance.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
      failFast: configured.fail_fast,
      acceptsReuse: incrementalReceiptVerifier(
        ledger,
        {
          task: child.task_id,
          repo: child.repo,
          branch: child.branch,
          base: childBase,
          head: childHead,
          dir,
          freeze: close.freeze_seq,
          floors: close.evidence_floor_seq,
          before: ev.seq,
          config: instance,
        },
        meta,
      ),
    };
    const references = passingWaivers(
      ledger,
      child,
      close,
      closeSeq,
      ev,
      meta,
      configured.stages,
      policy,
      getWaivers,
      childExpectation,
    );
    if (!references || verificationReceiptStages(meta, stages, parentExpectation)?.length !== stages.length) {
      const reason = `child ${isolated}forge verify witness lacks successful execution of all stages`;
      // A valid child witness may still be ineligible for inheritance.
      if (
        !newerPass &&
        !references &&
        fullVerificationStatus("pass", meta, stages, policy, undefined, childExpectation) === "fail"
      )
        return missing(reason);
      diagnostic ??= reason;
      continue;
    }
    if (
      !fullReceiptStillValid(
        ledger,
        {
          task: child.task_id,
          repo: child.repo,
          branch: child.branch,
          base: childBase,
          head: childHead,
          dir,
          freeze: close.freeze_seq,
          floors: close.evidence_floor_seq,
          before: closeSeq,
          config: instance,
        },
        ev.seq,
        childChoice?.selected_stages ?? stages,
      )
    )
      return missing("latest child forge verify witness failed");
    if (
      legacySource &&
      (ev.seq !== legacySource.seq || ev.entry_hash !== legacySource.entry_hash || environment !== "isolated")
    ) {
      newerPass = true;
      continue;
    }
    return {
      inherited: true,
      source: { seq: ev.seq, entry_hash: ev.entry_hash },
      policy_sha256: policy,
      environment,
      ...(references.length > 0 && { waivers: references }),
    };
  }
  return missing(diagnostic ?? absent);
}

/** Recheck the original source at the selected parent SHA against the current policy and depth. */
export function absorbedVerificationAt(
  ledger: TaskReadAccess,
  binding: BoundAbsorption,
  spec: TaskSpecState,
  head: string,
  depth: VerificationDepth,
  dir: string | undefined,
  instance: Instance | undefined,
): VerificationProof {
  const { proof, child, close, close_seq } = binding;
  if (head !== proof.new_head) return missing("parent candidate changed after absorption");
  if (!proof.verification.inherited) return proof.verification;
  if (binding.seq <= (spec.freeze_seq ?? Infinity))
    return missing("parent specification changed after absorption");
  if (!dir || !child.head_sha) return missing("original forge verify witness is unavailable");
  let sameTree: boolean;
  try {
    sameTree = withObjectReader(
      dir,
      Date.now() + 10_000,
      (reader) => reader.tree(proof.child_head) === reader.tree(head),
    );
  } catch {
    return missing("could not attest the closed child and parent candidate trees");
  }
  const original = proof.verification;
  const legacySource = original.environment === undefined ? original.source : undefined;
  let current: VerificationProof;
  try {
    current = planAbsorbedVerification(
      ledger,
      child,
      close,
      close_seq,
      depth,
      proof.base_sha,
      head,
      sameTree,
      dir,
      instance,
      legacySource,
    );
  } catch {
    return missing("original forge verify witness is unavailable");
  }
  if (!current.inherited) return current;
  if (
    current.policy_sha256 !== original.policy_sha256 ||
    current.environment !== (original.environment ?? "isolated")
  )
    return missing("verification policy changed after absorption");
  if (
    current.source?.seq !== original.source?.seq ||
    current.source?.entry_hash !== original.source?.entry_hash ||
    canonicalJson(current.waivers ?? []) !== canonicalJson(original.waivers ?? [])
  )
    return missing("original forge verify witness is unavailable");
  return current;
}
