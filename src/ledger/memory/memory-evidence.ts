import {
  validVerificationRetries,
  verificationRetries,
} from "../../verification-contracts/verification-retries";
import {
  fullReceiptStillValid,
  incrementalReceiptVerifier,
  receiptStructurallyValid,
} from "../domain-queries/incremental-verification";
import { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import { verificationPolicy } from "../../workflow/workflow-config";
import type { PhaseProjection } from "../phase/phase-types";
import { collectPhaseVerification, finalVerificationWitness } from "../phase/verification-witness";
import { currentTaskCheckout } from "../task-checkout/checkout";
import type { RelayBinding } from "../relay/relay-projection";
import { relative, resolve } from "node:path";
import { isOid } from "../../git/git";
import {
  completedVerificationStages,
  currentVerificationMeta,
  fullVerificationStatus,
  hasVerificationSelection,
  hasReuseReference,
  recordedVerificationSelection,
  recordedBlockedStages,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import {
  attachmentGeneration,
  boundAbsorptions,
  verificationFloor,
} from "../absorb-facts/absorb-evidence-bindings";
import { memoryText } from "./memory-text";
import { roleReviewFloor } from "../spec/spec-state";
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
  type VerificationDepth,
} from "../base/types";

type ReceiptStatus = "pass" | "fail" | "fallback" | "info" | "blocked" | "incomplete";
type EvidencePayload = {
  kind?: string;
  status?: ReceiptStatus;
  source?: unknown;
  summary?: unknown;
  meta?: FullVerificationMeta & {
    role?: string;
    report_status?: string;
    base?: string;
    head?: string;
    delivery_endpoint?: string;
    stage_receipts?: unknown;
    exit_code?: unknown;
    termination?: unknown;
  };
};
type Fact = { event: EventRecord; payload: EvidencePayload };
type Binding = {
  repo: TaskRepoRecord;
  task: TaskRecord;
  spec: TaskSpecState;
  generation: number | null;
};

const verificationKinds = new Set(["verify", "lint", "test", "build", "hurl"]);
const receiptStatuses = new Set<ReceiptStatus>(["pass", "fail", "fallback", "info", "blocked", "incomplete"]);

function recordedOid(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{7,64}$/i.test(value) ? value : null;
}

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

/** Match recorded versions against the attachment, without checking Git or inferring an absent branch. */
function bindingGap({ repo, spec, generation }: Binding, { event }: Fact, floor: number): string | null {
  if (!event.sha || !isOid(event.sha) || !repo.head_sha || !isOid(repo.head_sha)) return "missing_version";
  if (event.sha !== repo.head_sha) return "different_head";
  if (event.repo !== repo.repo || event.branch !== repo.branch) return "different_binding";
  if (generation === null || event.seq <= generation) return "different_attachment";
  if (spec.state === "AMENDED" || event.seq < floor) return "different_freeze";
  return null;
}

/** Expose receipt facts and their binding separately from readiness. Never publish receipt payloads. */
function receipt(fact: Fact | undefined, kind: string, gap: string | null, note: string | null = null) {
  return {
    kind,
    seq: fact?.event.seq ?? null,
    sha: recordedOid(fact?.event.sha),
    status: fact?.payload.status ?? null,
    source: fact ? evidenceSource(fact.payload, fact.event.actor) : null,
    freshness: !fact ? ("missing" as const) : gap ? ("stale" as const) : ("fresh" as const),
    summary: memoryText(fact?.payload.summary),
    reason: gap ?? note,
  };
}

function reviewReceipt(ledger: LedgerReader, binding: Binding, fact: Fact, role: string) {
  const { event, payload } = fact;
  const review = readReviewReceipt(event, binding.spec, ledger);
  const source = evidenceSource(payload, event.actor);
  const reportStatus = payload.meta?.report_status;
  const gap =
    bindingGap(binding, fact, roleReviewFloor(binding.spec, role)) ??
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

/** Publish only stage names and execution results; a recorded pass cannot prove current policy coverage. */
function stageResults(
  meta: EvidencePayload["meta"],
  retries?: ReadonlyMap<string, number>,
  acceptsReuse?: ReturnType<typeof incrementalReceiptVerifier>,
) {
  if (!Array.isArray(meta?.stages)) return [];
  return meta.stages.flatMap((stage: VerificationStageResult | null) => {
    const name = memoryText(stage?.stage, 96);
    if (!name) return [];
    const code =
      typeof stage?.exit_code === "number" && Number.isInteger(stage.exit_code) ? stage.exit_code : null;
    return [
      {
        stage: name,
        exit_code: code,
        ...(stage?.reused === true && {
          reused: true,
          reused_from_sha: recordedOid(stage.reused_from_sha),
          reused_from_seq: Number.isSafeInteger(stage.reused_from_seq) ? stage.reused_from_seq : null,
        }),
        ...(stage &&
          validVerificationRetries(stage, retries) &&
          stage.attempts !== undefined && {
            attempts: stage.attempts,
            ...(stage.flaky_recovered && { flaky_recovered: true as const }),
          }),
        status:
          code === null ||
          !stage ||
          !validVerificationRetries(stage, retries) ||
          (hasReuseReference(stage) && !acceptsReuse?.(stage))
            ? "unknown"
            : code !== 0 || stage.termination
              ? "fail"
              : "pass",
      },
    ];
  });
}

/** Check executable source and recorded execution depth before using a verification receipt. */
function verificationReceipt(
  ledger: LedgerReader,
  binding: Binding,
  fact: Fact | undefined,
  phase?: PhaseProjection,
) {
  const meta = fact?.payload.meta;
  let stages = stageResults(meta);
  const kind = fact?.payload.kind ?? "verify";
  const selection = kind === "verify" && meta ? recordedVerificationSelection(meta) : undefined;
  let depth: VerificationDepth | null = null;
  let gap: string | null = null;
  let note: string | null = null;
  if (fact) {
    const { event, payload } = fact;
    const { spec, task } = binding;
    gap = bindingGap(
      binding,
      fact,
      kind === "lint" ? spec.evidence_floor_seq.lint : verificationFloor(spec.evidence_floor_seq),
    );
    const source = evidenceSource(payload, event.actor);
    if (source !== "tool" || event.actor !== "tool")
      gap ??= source === "hook" ? "observation_only" : "unconfirmed_execution";
    else if (kind === "verify") {
      const phaseScope = meta?.verification_scope === "phase";
      const current = currentVerificationMeta(meta, spec.task_id, spec.freeze_seq, phaseScope);
      if (
        phaseScope &&
        (phase?.current.phase_id !== meta.phase_id || event.seq <= (phase?.current.start_seq ?? 0))
      )
        gap ??= "different_phase";
      if (!current || spec.state !== "FROZEN" || event.seq <= (spec.freeze_seq ?? 0))
        gap ??= "different_freeze";
      if (meta?.mode === "all" && (stages.length || meta.startup_failure || selection))
        depth = phaseScope ? "targeted" : "full";
      const recordedStages = Array.isArray(current?.stages)
        ? current.stages.flatMap((stage) =>
            typeof stage?.stage === "string" && stage.stage ? [stage.stage] : [],
          )
        : [];
      let acceptsReuse: ReturnType<typeof incrementalReceiptVerifier> | undefined;
      let retries: ReturnType<typeof verificationRetries> | undefined;
      if (current && event.sha) {
        try {
          const config = resolveInstance(ledger.workbenchRoot);
          const context = {
            task: task.task_id,
            repo: binding.repo.repo,
            branch: binding.repo.branch,
            base: binding.repo.base_sha,
            head: event.sha,
            dir: resolve(ledger.workbenchRoot, binding.repo.repo),
            freeze: spec.freeze_seq,
            floors: spec.evidence_floor_seq,
            before: Number.MAX_SAFE_INTEGER,
            config,
          };
          const structural = receiptStructurallyValid(
            ledger,
            { ...context, before: event.seq + 1 },
            event.seq,
          );
          if (structural) {
            retries = verificationRetries(config.stages);
            if (!phaseScope)
              acceptsReuse = incrementalReceiptVerifier(ledger, { ...context, before: event.seq }, current);
          }
          if (!structural && payload.status === "fail" && (current.startup_failure || current.failed_phase)) {
            const environment = current.environment;
            const settings = resolveVerificationForRepo(config, binding.repo.repo);
            if (
              (environment === "isolated" || environment === settings.environment) &&
              current.policy_sha256 ===
                verificationPolicy(
                  ledger.workbenchRoot,
                  binding.repo.repo,
                  event.sha,
                  config,
                  environment,
                  context.dir,
                )
            )
              retries = verificationRetries(config.stages);
          }
          if (
            !phaseScope &&
            payload.status === "pass" &&
            !fullReceiptStillValid(ledger, context, event.seq, selection?.selected_stages ?? recordedStages)
          )
            gap ??= "incomplete_stages";
        } catch {
          // Unavailable configuration cannot confirm retries or inherited evidence.
        }
      }
      stages = stageResults(meta, retries, acceptsReuse);
      if (
        payload.status === "pass" &&
        (!current?.policy_sha256 ||
          !/^[a-f0-9]{64}$/.test(current.policy_sha256) ||
          current.startup_failure ||
          (hasVerificationSelection(current)
            ? fullVerificationStatus(
                "pass",
                current,
                selection?.ids ?? [],
                current.policy_sha256,
                undefined,
                {
                  selection,
                  retries,
                  acceptsReuse,
                },
              ) !== "pass"
            : !completedVerificationStages(current.stages, recordedStages, current, retries)))
      )
        gap ??= "incomplete_stages";
      note = phaseScope ? "phase_verification" : "policy_requires_readiness";
    } else {
      if (kind === "test" || kind === "hurl") {
        if (meta?.mode === "targeted") depth = "targeted";
      } else gap ??= kind === "build" ? "compile_only" : "lint_only";
      if (
        meta?.review_task_id !== task.task_id ||
        meta?.freeze_seq !== spec.freeze_seq ||
        spec.freeze_seq === null ||
        event.seq <= spec.freeze_seq
      )
        gap ??= "different_freeze";
      if (!depth || depth !== task.verification_depth) gap ??= "insufficient_depth";
      if (payload.status === "pass" && (meta?.exit_code !== 0 || meta.termination))
        gap ??= "unconfirmed_execution";
    }
    if (payload.status !== "pass" && payload.status !== "fail") gap ??= "unconfirmed_execution";
  }
  return {
    ...receipt(fact, kind, gap, note),
    depth,
    stages,
    ...(meta?.verification_scope === "phase" && {
      verification_scope: "phase" as const,
      phase_id: memoryText(meta.phase_id, 160),
      requested_stages: Array.isArray(meta.requested_stages)
        ? meta.requested_stages.map((id) => memoryText(id, 96))
        : [],
    }),
    ...(selection && {
      ...(meta?.blocked_stages?.length && {
        blocked_stages: (recordedBlockedStages(meta, selection.selected_stages) ?? []).map(
          ({ id, reason, blocked_by }) => ({
            id: memoryText(id, 96) ?? "",
            reason,
            blocked_by: blocked_by.map((upstream) => memoryText(upstream, 96) ?? ""),
          }),
        ),
      }),
      skipped_stages: selection.skipped_stages.map(({ id, reason }) => ({
        id: memoryText(id, 96) ?? "",
        reason,
      })),
    }),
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
              ? kind === "verify" && payload.meta?.verification_scope === "phase"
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
      const { dir, head } = currentTaskCheckout(ledger.workbenchRoot, repo, "projection");
      if (head === liveHead) {
        const seq = finalVerificationWitness(ledger, task.task_id, repo, dir, head, spec.freeze_seq);
        if (seq !== undefined) return { status: "pass" as const, seq };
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
