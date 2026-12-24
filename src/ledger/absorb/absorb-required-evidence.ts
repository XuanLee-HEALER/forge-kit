import { withObjectReader } from "../../git/range-objects";
import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { installedInstance } from "../../workbench/workflow-config";
import { advancementProof } from "../advance/proof";
import { eventPayload, type ReceiptRuleContext } from "../advance/receipts";
import { applyAdvancements } from "../advance/readiness";
import { resolveTaskCheckout } from "../checkout";
import { readinessContext, type Context } from "../readiness/readiness-context";
import { collectEvidence, requiredEvidenceStatus } from "../readiness/readiness-evidence";
import {
  checkRequiredEvidence,
  requiredEvidenceHint,
  type Gaps,
  type RequiredEvidenceResult,
} from "../readiness/readiness-gaps";
import { uniformReviewFloors } from "../spec/spec-state";
import type { TaskQueryReader } from "../read-queries";
import {
  canonicalJson,
  computeEntryHash,
  type EventRecord,
  type TaskReadAccess,
  type TaskRepoRecord,
} from "../types";
import {
  boundAbsorptions,
  type ClosedEvidence,
  type RequiredEvidenceProof,
  type SourceReference,
} from "./absorb-evidence-bindings";

type Child = ClosedEvidence["closed_repos"][number];
type Instance = ReturnType<typeof resolveInstance>;

function reference({ seq, entry_hash }: EventRecord): SourceReference {
  return { seq, entry_hash };
}

/** Select current exact outcomes in the closed attachment before filling any gaps by advancement. */
function closedRequiredEvidence(
  ledger: TaskReadAccess,
  child: Child,
  close: ClosedEvidence,
  closeSeq: number,
  dir: string,
  instance: Instance,
  requiredKinds: Set<string>,
) {
  const selected = new Map<string, RequiredEvidenceProof>();
  const head = child.head_sha;
  if (!head || close.freeze_seq === null) return selected;
  const events = ledger.getTaskEvents(child.task_id).filter(({ seq }) => seq < closeSeq);
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const ctx: ReceiptRuleContext & { ledger: TaskReadAccess } = {
    ledger,
    instance,
    verification: resolveVerificationForRepo(instance, child.repo),
    floors: close.evidence_floor_seq,
    params: { task_id: child.task_id, repo: child.repo, branch: child.branch, head_sha: head },
    specState: {
      task_id: child.task_id,
      state: "FROZEN",
      freeze_seq: close.freeze_seq,
      drift_detected: false,
      evidence_floor_seq: close.evidence_floor_seq,
      review_floor_seq: close.review_floor_seq ?? uniformReviewFloors(close.freeze_seq),
    },
    requiredKinds,
  };
  const decided = new Set<string>();
  const directFloor = Math.max(child.attachment_seq, close.freeze_seq);
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.seq <= directFloor) break;
    if (
      event.event_type !== "EVIDENCE_CAPTURED" ||
      event.repo !== child.repo ||
      event.branch !== child.branch ||
      event.sha !== head
    )
      continue;
    const receipt = eventPayload<{
      kind: string;
      status: string;
      source: unknown;
      meta: { freeze_seq?: number; review_task_id?: string };
    }>(event);
    if (!receipt.kind || decided.has(receipt.kind)) continue;
    const status = requiredEvidenceStatus(ctx, event, receipt);
    if (!status) continue;
    decided.add(receipt.kind);
    const meta = receipt.meta;
    if (
      status === "pass" &&
      (meta?.freeze_seq === undefined || meta.freeze_seq === close.freeze_seq) &&
      (meta?.review_task_id === undefined || meta.review_task_id === child.task_id) &&
      event.prev_hash === bySeq.get(event.seq - 1)?.entry_hash &&
      computeEntryHash(event) === event.entry_hash
    )
      selected.set(receipt.kind, { kind: receipt.kind, source: reference(event) });
  }
  if (
    decided.size === requiredKinds.size ||
    !events.some(
      (event) =>
        event.event_type === "EVIDENCE_ADVANCED" &&
        event.repo === child.repo &&
        event.branch === child.branch &&
        event.sha === head &&
        event.seq > child.attachment_seq,
    )
  )
    return selected;
  const { projections } = advancementProof(
    { ...ctx, task: { verification_depth: close.verification_depth } },
    child,
    dir,
    head,
    events,
  );
  for (let i = projections.length - 1; i >= 0; i--) {
    const record = projections[i];
    if (
      !record.valid ||
      record.sha !== head ||
      !record.kind ||
      !requiredKinds.has(record.kind) ||
      decided.has(record.kind) ||
      record.root_receipt_seq === undefined
    )
      continue;
    const root = bySeq.get(record.root_receipt_seq);
    const advance = bySeq.get(record.seq);
    if (root && advance && root.seq > child.attachment_seq) {
      selected.set(record.kind, {
        kind: record.kind,
        source: reference(root),
        advancement: reference(advance),
      });
      decided.add(record.kind);
    }
  }
  return selected;
}

/** Plan per-kind inheritance from a normal close and retain the exact underlying event identity. */
export function planAbsorbedRequiredEvidence(
  ledger: TaskQueryReader,
  parent: TaskRepoRecord,
  child: Child,
  close: ClosedEvidence,
  closeSeq: number,
  head: string,
  dir: string,
  instance: Instance | undefined,
  { eligible, existing }: { eligible: boolean; existing: boolean },
) {
  const verification = instance && resolveVerificationForRepo(instance, child.repo);
  const requiredKinds = new Set(verification?.required_evidence);
  const inherited =
    eligible && instance && requiredKinds.size
      ? closedRequiredEvidence(ledger, child, close, closeSeq, dir, instance, requiredKinds)
      : new Map<string, RequiredEvidenceProof>();
  const gaps: string[] = [];
  const next_steps: string[] = [];
  if (requiredKinds.size) {
    const params = { task_id: parent.task_id, repo: parent.repo, branch: parent.branch, head_sha: head };
    let outcomes: Pick<RequiredEvidenceResult, "kind" | "status">[];
    if (existing) {
      const ctx = readinessContext(
        ledger,
        { ...params, checkoutDir: dir, specLockScope: "attachment" },
        ledger.getTask(parent.task_id)!,
        false,
      );
      const evidence = collectEvidence(ctx);
      applyAdvancements(ctx, evidence);
      const readiness: Gaps = { missing: [], hasExplicitFailure: false };
      outcomes = checkRequiredEvidence(ctx, evidence.latestRequired, readiness);
    } else {
      outcomes = [...requiredKinds].map((kind) => ({ kind, status: "missing" }));
    }
    for (const { kind, status } of outcomes) {
      if (status === "pass" || status === "waived" || (status === "missing" && inherited.has(kind))) continue;
      gaps.push(
        (status === "fail" ? "Latest required evidence" : "Missing required evidence") +
          ` "${kind}"${status === "fail" ? " failed" : ""} for ${parent.repo}@${head}`,
      );
      next_steps.push(requiredEvidenceHint(params, parent.branch, kind));
    }
  }
  return {
    ...(inherited.size && { required_evidence: [...inherited.values()] }),
    gaps,
    next_steps,
    recheck() {
      if (!requiredKinds.size) return;
      const current = installedInstance(ledger.workbenchRoot);
      if (
        !current ||
        canonicalJson(resolveVerificationForRepo(current, child.repo)) !== canonicalJson(verification)
      )
        throw new Error("Required evidence policy changed during absorb: " + child.repo);
    },
  };
}

/** Credit exact, still-verifiable child evidence only after the parent's own results have been considered. */
export function recordAbsorbedRequiredEvidence(
  ctx: Context,
  latestRequired: ReturnType<typeof collectEvidence>["latestRequired"],
) {
  const { attachments, instance, requiredKinds, ledger, specState, params } = ctx;
  if (!instance || !requiredKinds.size || attachments.length !== 1) return;
  const pending = new Set([...requiredKinds].filter((kind) => !latestRequired.has(kind)));
  if (!pending.size) return;
  const [attachment] = attachments;
  const absorptions = boundAbsorptions(ledger, attachment, specState, "required");
  for (const binding of absorptions.reverse()) {
    const { proof, child, close, close_seq } = binding;
    if (!pending.size) break;
    if (proof.new_head !== params.head_sha || !Array.isArray(proof.required_evidence)) continue;
    try {
      const dir = params.checkoutDir ?? resolveTaskCheckout(ledger.workbenchRoot, attachment).dir;
      const sameTree = withObjectReader(
        dir,
        Date.now() + 10_000,
        (objects) => objects.tree(proof.child_head) === objects.tree(proof.new_head),
      );
      if (!sameTree) continue;
      const sources = closedRequiredEvidence(ledger, child, close, close_seq, dir, instance, pending);
      for (const prior of proof.required_evidence) {
        const active = sources.get(prior.kind);
        if (!pending.has(prior.kind) || !active || canonicalJson(active) !== canonicalJson(prior)) continue;
        latestRequired.set(prior.kind, {
          seq: active.source.seq,
          status: "pass",
          source: active.advancement ? "child_advanced" : "child_direct",
          child_id: child.task_id,
          ...(active.advancement && { advancement_seq: active.advancement.seq }),
        });
        pending.delete(prior.kind);
      }
    } catch {
      // A missing Git object or unreadable proof cannot supply inherited evidence.
    }
  }
}
