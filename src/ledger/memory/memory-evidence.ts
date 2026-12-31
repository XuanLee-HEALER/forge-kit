import type { PhaseProjection } from "../phase/phase-types";
import { finalVerificationEvidence } from "../phase/final-verification";
import { collectPhaseVerification } from "../phase/verification-witness";
import { currentTaskCheckout } from "../task-checkout/checkout";
import type { RelayBinding } from "../relay/relay-projection";
import { relative, resolve } from "node:path";
import { attachmentGeneration, boundAbsorptions } from "../absorb-facts/absorb-evidence-bindings";
import { memoryText } from "./memory-text";
import { historicalReviewBindings, roleReviewFloor } from "../spec/spec-state";
import { readReviewReceipt } from "../review-facts/review-receipt";
import {
  evidenceSource,
  isRolloutEndpoint,
  normalizeReviewRole,
  reviewFactKind,
  type EventRecord,
  type LedgerReader,
  type TaskRecord,
  type TaskRepoRecord,
  type TaskSpecState,
} from "../base/types";
import {
  bindingGap,
  receipt,
  recordedOid,
  type Binding,
  type Fact,
  type EvidencePayload,
  type ReceiptStatus,
} from "./memory-receipt";
import { verificationReceipt } from "./memory-verification";

const verificationKinds = new Set(["verify", "lint", "test", "build", "hurl"]);
const receiptStatuses = new Set<ReceiptStatus>(["pass", "fail", "fallback", "info", "blocked", "incomplete"]);

/** Parse only evidence with a known result status. Invalid rows do not attest a check. */
function readFact(event: EventRecord): Fact | undefined {
  try {
    const payload = JSON.parse(event.payload_json) as EvidencePayload | null;
    if (typeof payload?.kind === "string" && payload.status && receiptStatuses.has(payload.status))
      return { event, payload };
  } catch {
    // A malformed event cannot attest a result.
  }
}

function reviewReceipt(ledger: LedgerReader, binding: Binding, fact: Fact, role: string) {
  const { event, payload } = fact;
  const bindings = historicalReviewBindings(ledger, binding.spec.task_id);
  const review = readReviewReceipt(event, binding.spec, ledger, bindings);
  const source = evidenceSource(payload, event.actor);
  const reportStatus = payload.meta?.report_status;
  const gap =
    bindingGap(binding, fact, roleReviewFloor(binding.spec, role, event.repo, bindings)) ??
    (!review && source === "subagent" ? "different_freeze" : null) ??
    (source === "hook" ? "observation_only" : null) ??
    (!review || source !== "subagent" ? "unconfirmed_review" : null);
  return {
    ...receipt(fact, "review", gap, "coverage_requires_readiness"),
    role: memoryText(role, 96),
    base_sha: recordedOid(payload.meta?.base),
    status:
      review?.status ??
      (reportStatus === "blocked" || reportStatus === "incomplete" ? reportStatus : (payload.status ?? null)),
  };
}

/** Check the version binding and recorded target confirmations without looking up live delivery state. */
function deliveryReceipt(binding: Binding, fact: Fact | undefined, category: "fat" | "deployment") {
  if (!fact) return receipt(undefined, category, null);
  const { event, payload } = fact;
  const { repo, task, spec } = binding;
  const source = evidenceSource(payload, event.actor);
  const endpoint = payload.meta?.delivery_endpoint;
  const kind = payload.kind ?? category;
  let gap = bindingGap(binding, fact, spec.evidence_floor_seq.fat);
  if (
    spec.freeze_seq !== null &&
    (event.seq <= spec.freeze_seq ||
      (payload.meta?.freeze_seq !== undefined && payload.meta.freeze_seq !== spec.freeze_seq))
  )
    gap ??= "different_freeze";
  if (source === "hook") gap ??= "observation_only";
  if (payload.status !== "pass" && payload.status !== "fail") gap ??= "unconfirmed_delivery";
  if (endpoint && endpoint !== (category === "fat" ? "fat" : task.endpoint)) gap ??= "different_endpoint";
  if (category === "deployment" && kind === "prod" && !isRolloutEndpoint(task.endpoint))
    gap ??= "different_endpoint";
  if (kind === "prod" && task.endpoint !== "prod" && (source !== "tool" || endpoint !== task.endpoint))
    gap ??= "unconfirmed_delivery";
  const stages = payload.meta?.stage_receipts;
  if (
    stages !== undefined &&
    (source !== "tool" ||
      !Array.isArray(stages) ||
      stages.length === 0 ||
      !stages.every(
        (stage) =>
          stage?.state === "completed" &&
          stage.endpoint === endpoint &&
          Array.isArray(stage.versions) &&
          stage.versions.some(
            (version: { repo?: string; head?: string } | null) =>
              version?.repo === repo.repo && version.head === repo.head_sha,
          ),
      ))
  )
    gap ??= "unconfirmed_delivery";
  return receipt(fact, kind, gap, category === "deployment" ? "delivery_requires_readiness" : null);
}

function key(repo: string, branch: string) {
  return JSON.stringify([repo, branch]);
}

/** Select the last registered facts by repository, branch and category before checking any bindings. */
function latestFacts(ledger: LedgerReader, task: string, repos: TaskRepoRecord[]) {
  const mounted = new Map<string, TaskRepoRecord[]>();
  for (const repo of repos) {
    const branches = mounted.get(repo.repo) ?? [];
    branches.push(repo);
    mounted.set(repo.repo, branches);
  }
  const facts = new Map<string, Map<string, Fact>>();
  for (const event of ledger.db
    .query<EventRecord, [string]>(
      "SELECT * FROM events WHERE task_id=? AND event_type='EVIDENCE_CAPTURED' ORDER BY seq",
    )
    .iterate(task)) {
    if (!event.repo) continue;
    const branches = mounted.get(
      relative(ledger.workbenchRoot, resolve(ledger.workbenchRoot, event.repo)) || ".",
    );
    if (!branches) continue;
    const matches = branches.filter((repo) =>
      event.branch !== null
        ? repo.branch === event.branch
        : branches.length === 1 || repo.head_sha === event.sha,
    );
    if (matches.length !== 1) continue;
    const fact = readFact(event);
    if (!fact) continue;
    const { payload } = fact;
    const kind = payload.kind!;
    if (
      kind === "verify" &&
      payload.meta?.verification_profile !== undefined &&
      typeof payload.meta.verification_profile !== "string"
    )
      continue;

    const category =
      reviewFactKind(payload) === "review"
        ? "review:" + normalizeReviewRole(typeof payload.meta?.role === "string" ? payload.meta.role : null)
        : kind === "fat" ||
            (kind === "hurl" && evidenceSource(payload, event.actor) === "hook") ||
            (kind === "prod" && payload.meta?.delivery_endpoint === "fat")
          ? "fat"
          : kind === "deploy" || kind === "prod"
            ? "deployment"
            : verificationKinds.has(kind)
              ? kind === "verify" && typeof payload.meta?.verification_profile === "string"
                ? JSON.stringify([
                    "verification_profile",
                    payload.meta.verification_profile,
                    payload.meta.verification_scope === "phase" ? "phase" : "full",
                  ])
                : kind === "verify" && payload.meta?.verification_scope === "phase"
                  ? "phase_verification"
                  : "verification"
              : null;
    if (!category) continue;
    const target = key(matches[0].repo, matches[0].branch);
    const byCategory = facts.get(target) ?? new Map<string, Fact>();
    byCategory.set(category, fact);
    facts.set(target, byCategory);
  }
  return facts;
}

/** Read each attachment's latest evidence and retain bound child evidence as a separate fact. */
export function memoryRepos(
  ledger: LedgerReader,
  task: TaskRecord,
  spec: TaskSpecState,
  bindings: RelayBinding[],
  phase?: PhaseProjection,
) {
  const facts = latestFacts(
    ledger,
    task.task_id,
    bindings.map(({ attachment }) => attachment),
  );
  return bindings.map(({ attachment: repo, liveHead }) => {
    const binding = { repo, task, spec, generation: attachmentGeneration(ledger, repo) };
    const latest = facts.get(key(repo.repo, repo.branch));
    const reviews = [...(latest?.entries() ?? [])]
      .filter(([category]) => category.startsWith("review:"))
      .sort((a, b) => a[1].event.seq - b[1].event.seq)
      .map(([category, fact]) => reviewReceipt(ledger, binding, fact, category.slice("review:".length)));
    const verificationProfiles = [...(latest?.entries() ?? [])]
      .filter(([category]) => category.startsWith('["verification_profile",'))
      .map(([, fact]) => verificationReceipt(ledger, binding, fact, phase));
    const inheritedReview = boundAbsorptions(ledger, repo, spec, "review").at(-1);
    const inheritedVerification = boundAbsorptions(ledger, repo, spec, "verify").at(-1);
    return {
      repo: memoryText(repo.repo, 256) ?? "",
      branch: memoryText(repo.branch, 256) ?? "",
      base_sha: recordedOid(repo.base_sha),
      head_sha: recordedOid(repo.head_sha),
      live_head_sha: liveHead,
      reviews,
      verification: verificationReceipt(ledger, binding, latest?.get("verification")),
      ...(verificationProfiles.length && { verification_profiles: verificationProfiles }),
      ...(phase && {
        phase_verification: phaseVerification(
          ledger,
          binding,
          latest?.get("phase_verification"),
          phase,
          liveHead,
        ),
        final_full_verification: finalFullVerification(ledger, binding, liveHead),
      }),
      fat: deliveryReceipt(binding, latest?.get("fat"), "fat"),
      deployment: deliveryReceipt(binding, latest?.get("deployment"), "deployment"),
      inherited: {
        review: inheritedReview
          ? {
              seq: inheritedReview.seq,
              sha: recordedOid(inheritedReview.proof.new_head),
              reason: "coverage_requires_readiness",
            }
          : null,
        verification: inheritedVerification
          ? {
              seq: inheritedVerification.seq,
              sha: recordedOid(inheritedVerification.proof.new_head),
              reason:
                memoryText(inheritedVerification.proof.verification.reason) ?? "policy_requires_readiness",
            }
          : null,
      },
    };
  });
}

/** Evaluate the same full verification gate as readiness without treating phase receipts as full coverage. */
function finalFullVerification(ledger: LedgerReader, { repo, task, spec }: Binding, liveHead: string | null) {
  if (liveHead && spec.state === "FROZEN") {
    try {
      const { head } = currentTaskCheckout(ledger.workbenchRoot, repo, "projection");
      if (head === liveHead) {
        const { seq, missing_profile } = finalVerificationEvidence(ledger, task.task_id, repo, head, spec);
        if (seq !== undefined) return { status: "pass" as const, seq };
        if (missing_profile !== undefined) return { status: "required" as const, seq: null, missing_profile };
      }
    } catch {
      // Unavailable live inputs cannot establish the final gate.
    }
  }
  return { status: "required" as const, seq: null };
}

/** Resolve current phase freshness separately from the task's full verification evidence. */
function phaseVerification(
  ledger: LedgerReader,
  binding: Binding,
  fact: Fact | undefined,
  phase: PhaseProjection,
  liveHead: string | null,
) {
  const result = verificationReceipt(ledger, binding, fact, phase);
  if (result.freshness !== "fresh" || !fact) return result;
  const { repo, task, spec } = binding;
  const target = phase.current.targets.find(
    (target) => target.repo === repo.repo && target.branch === repo.branch,
  );
  let reason: string | undefined;
  if (!target || fact.event.sha !== liveHead) reason = "different_live_binding";
  else if (result.status === "pass" && spec.freeze_seq !== null && liveHead) {
    try {
      const latest = collectPhaseVerification(
        ledger,
        task.task_id,
        repo,
        target,
        phase.current.phase_id,
        liveHead,
        spec.freeze_seq,
        phase.current.start_seq,
      );
      if (latest !== fact.event.seq) reason = "later_verification";
    } catch {
      reason = "phase_verification_requires_readiness";
    }
  }
  return reason ? { ...result, freshness: "stale" as const, reason } : result;
}
