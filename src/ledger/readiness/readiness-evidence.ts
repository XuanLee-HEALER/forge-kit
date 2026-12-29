import { verificationRetries } from "../../verification-contracts/verification-retries";
import {
  fullReceiptInvalidation,
  incrementalReceiptVerifier,
  receiptStructurallyValid,
} from "../domain-queries/incremental-verification";
import { resolve } from "node:path";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import type { EvidenceSourceRecord } from "./evidence-sources";
import { isOid } from "../../git/git";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  hasVerificationSelection,
  hasReuseReference,
  verificationReceiptStages,
  verificationStageFacts,
  type FullVerificationMeta,
} from "../../verification-contracts/verification-receipt";
import { boundAbsorptions } from "../absorb-facts/absorb-evidence-bindings";
import { absorbedVerificationAt } from "../absorb-facts/absorb-verification";
import {
  waivedStageTargetedReceipt,
  waiverReferenceValid,
  type WaiverReceipt,
} from "../review-facts/baseline-waivers-read";
import { hasLocalPushCommit } from "../../git/push-refs";
import { isToolPushEvidence, matchesPushReceipt } from "./push-receipt";
import type { Context } from "./readiness-context";
import { evidenceSource, EXECUTABLE_EVIDENCE, isRolloutEndpoint, type EvidenceSource } from "../base/types";

export type EvidenceResult = {
  seq: number;
  status: "pass" | "fail";
  source?: Exclude<EvidenceSourceRecord["source"], "direct">;
  root_receipt_seq?: number;
  advancement_seq?: number;
  child_id?: string;
};

type Payload = {
  source?: EvidenceSource;
  kind?: string;
  status?: string;
  summary?: string;
  meta?: FullVerificationMeta & {
    stage_receipts?: {
      stage: string;
      state: string;
      endpoint: string;
      versions: { repo: string; head: string }[];
    }[];
    pr_head_oid?: string;
    state?: string;
    base_branch?: string;
    target_oid?: string;
    pr_url?: string;
    delivery_endpoint?: string;
    remote?: unknown;
    remote_ref?: unknown;
    remote_oid?: unknown;
    pushed_head?: unknown;
  };
};
export type BranchEvidence = {
  checks: Map<string, string>;
  baselineWaivers?: WaiverReceipt[];
  needsTargetedTest?: boolean;
  unexecutedStages?: string[];
  endpoint?: string;
  absorptionVerificationGap?: string;
  verificationReceipt?: EvidenceResult;
  verificationInvalidatedBy?: string;
  carriedVerification?: EvidenceSourceRecord;
  hasWaivableVerificationFailure?: boolean;
};

/** Read attachment history and evidence for the candidate SHA in event order. */
function readEvents({ ledger, params }: Context) {
  return ledger.db
    .query(
      `SELECT seq, actor, repo, branch, sha, event_type, payload_json FROM events
       WHERE task_id = ? AND canonical_repo(repo) = canonical_repo(?)
         AND (event_type IN ('REPO_ATTACHED','REPO_DETACHED') OR (event_type='EVIDENCE_CAPTURED' AND sha=?))
       ORDER BY seq ASC`,
    )
    .all(params.task_id, params.repo, params.head_sha) as Array<{
    seq: number;
    event_type: string;
    repo: string | null;
    branch: string | null;
    sha: string | null;
    actor: string;
    payload_json: string;
  }>;
}
type ReceiptEvent = ReturnType<typeof readEvents>[number];

/** Apply an eligible verification receipt with its policy and waiver checks to the branch record. */
function recordVerification(ctx: Context, p: Payload, ev: ReceiptEvent, evidence: BranchEvidence) {
  const {
    requireFullVerification,
    params,
    specState,
    floors,
    verification,
    expectedPolicy,
    waiverBinding,
    ledger,
  } = ctx;
  if (
    requireFullVerification &&
    p.status &&
    p.kind === "verify" &&
    ev.actor === "tool" &&
    evidenceSource(p, ev.actor) === "tool" &&
    ev.seq >= Math.max(floors.lint, floors.test, (specState.freeze_seq ?? 0) + 1)
  ) {
    const meta = currentVerificationMeta(p.meta, params.task_id, specState.freeze_seq);
    if (meta) {
      const policy = expectedPolicy(meta.environment);
      const expectation = {
        conditional: ctx.conditional,
        retries: ctx.instance && verificationRetries(ctx.instance.stages),
        dependencies:
          ctx.instance &&
          new Map([...ctx.instance.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
        failFast: verification?.fail_fast,
        acceptsReuse:
          ctx.instance && ctx.attachments.length === 1 && ev.branch === ctx.attachments[0].branch
            ? incrementalReceiptVerifier(
                ledger,
                {
                  task: params.task_id,
                  repo: params.repo,
                  branch: ev.branch,
                  base: ctx.attachments[0].base_sha,
                  head: params.head_sha,
                  dir: ctx.policyCheckout ?? resolve(ledger.workbenchRoot, params.repo),
                  freeze: specState.freeze_seq,
                  floors,
                  before: ev.seq,
                  config: ctx.instance,
                },
                meta,
              )
            : undefined,
        selection:
          policy !== undefined && policy === meta.policy_sha256 && hasVerificationSelection(meta)
            ? ctx.expectedVerificationSelection()
            : undefined,
      };
      const references: WaiverReceipt[] = [];
      let needsTargetedTest = false;
      let status = fullVerificationStatus(
        p.status,
        meta,
        verification?.stages ?? [],
        policy,
        (result) => {
          if (!waiverBinding || ev.branch !== waiverBinding.branch) return false;
          const waivers = ctx.getWaivers(true);
          const waiver = waiverReferenceValid(waivers, waiverBinding, result, ev.seq, meta);
          if (!waiver) return false;
          const targetedSeq = waivedStageTargetedReceipt(
            ledger,
            waiver,
            waiverBinding,
            result,
            ev.seq,
            floors.test,
            ctx.targeted,
          );
          if (targetedSeq === undefined) {
            needsTargetedTest = true;
            return false;
          }
          references.push({
            repo: params.repo,
            head: params.head_sha,
            stage_id: result.stage,
            waiver_id: waiver.waiver_id,
            verification_seq: ev.seq,
            targeted_seq: targetedSeq,
          });
          return true;
        },
        expectation,
      );
      let invalidatedBy: string | undefined;
      if (
        status === "pass" &&
        ctx.instance &&
        ctx.attachments.length === 1 &&
        ev.branch === ctx.attachments[0].branch
      ) {
        invalidatedBy = fullReceiptInvalidation(
          ledger,
          {
            task: params.task_id,
            repo: params.repo,
            branch: ev.branch,
            base: ctx.attachments[0].base_sha,
            head: params.head_sha,
            dir: ctx.policyCheckout ?? resolve(ledger.workbenchRoot, params.repo),
            freeze: specState.freeze_seq,
            floors,
            before: Number.MAX_SAFE_INTEGER,
            config: ctx.instance,
          },
          ev.seq,
          expectation.selection?.selected_stages ?? verification?.stages ?? [],
        );
        if (invalidatedBy) status = "fail";
      }
      if (status === "fail") {
        evidence.verificationInvalidatedBy = invalidatedBy;
        evidence.checks.set("verify", "fail");
        evidence.verificationReceipt = { seq: ev.seq, status };
        const eligibleStages = verificationReceiptStages(meta, verification?.stages ?? [], expectation);
        const inherited =
          Array.isArray(meta.stages) && meta.stages.some((result) => result && hasReuseReference(result));
        const referencesValid =
          !inherited ||
          (ctx.instance &&
            ctx.attachments.length === 1 &&
            ev.branch === ctx.attachments[0].branch &&
            receiptStructurallyValid(
              ledger,
              {
                task: params.task_id,
                repo: params.repo,
                branch: ev.branch,
                base: ctx.attachments[0].base_sha,
                head: params.head_sha,
                dir: ctx.policyCheckout ?? resolve(ledger.workbenchRoot, params.repo),
                freeze: specState.freeze_seq,
                floors,
                before: ev.seq + 1,
                config: ctx.instance,
              },
              ev.seq,
            ));
        const executedResults =
          referencesValid &&
          eligibleStages &&
          verificationStageFacts(p.status, meta, eligibleStages, expectation);
        evidence.hasWaivableVerificationFailure =
          p.status === "fail" &&
          !meta.startup_failure &&
          !meta.failed_phase &&
          policy !== undefined &&
          policy === meta.policy_sha256 &&
          (meta.environment === "isolated" || meta.environment === verification?.environment) &&
          !!executedResults &&
          executedResults.some(
            (stage) =>
              eligibleStages?.includes(stage?.stage) &&
              stage.termination === "" &&
              Number.isInteger(stage?.exit_code) &&
              stage.exit_code !== 0,
          );
        evidence.baselineWaivers = undefined;
        evidence.needsTargetedTest = needsTargetedTest;
        const executed = new Set(executedResults ? executedResults.map((result) => result.stage) : []);
        evidence.unexecutedStages = (eligibleStages ?? verification?.stages)?.filter(
          (stage) => !executed.has(stage),
        );
      }
      if (status === "pass" && waiverBinding && ev.branch === waiverBinding.branch) {
        evidence.verificationInvalidatedBy = undefined;
        evidence.checks.set("verify", "pass");
        evidence.verificationReceipt = { seq: ev.seq, status };
        evidence.hasWaivableVerificationFailure = false;
        evidence.baselineWaivers = references;
        evidence.needsTargetedTest = false;
        evidence.unexecutedStages = undefined;
      }
    }
  }
}

/** Apply delivery receipts only when their endpoint, candidate, branch, and stage evidence qualify. */
export function recordEndpoint(
  {
    task,
    attachments,
    rolloutStages,
    acceptsPushReceipt,
    currentWorkflow,
    config,
    params,
    floors,
    ledger,
  }: Context,
  p: Payload,
  ev: ReceiptEvent,
  evidence: BranchEvidence,
) {
  if (
    params.checkEndpoint &&
    acceptsPushReceipt &&
    p.kind === "push" &&
    attachments.length === 1 &&
    matchesPushReceipt(ledger.workbenchRoot, ev, p, params.repo, attachments[0].branch, params.head_sha) &&
    hasLocalPushCommit(params.checkoutDir ?? resolve(ledger.workbenchRoot, params.repo), params.head_sha)
  ) {
    evidence.endpoint = "pass";
    return;
  }
  if (
    (task.endpoint === "pr" &&
      p.kind === "pr" &&
      attachments.length === 1 &&
      ev.branch === attachments[0].branch) ||
    (task.endpoint === "fat" &&
      !rolloutStages.length &&
      (p.kind === "fat" || (p.kind === "hurl" && evidenceSource(p, ev.actor) === "hook"))) ||
    (isRolloutEndpoint(task.endpoint) &&
      p.kind === "prod" &&
      (task.endpoint === "prod" ||
        (evidenceSource(p, ev.actor) === "tool" && p.meta?.delivery_endpoint === task.endpoint)))
  ) {
    if (
      currentWorkflow &&
      p.kind === "prod" &&
      p.status === "pass" &&
      task.endpoint !== "prod" &&
      config?.delivery.value.endpoint !== task.endpoint
    )
      return;
    if (
      p.kind === "prod" &&
      p.status === "pass" &&
      rolloutStages.length &&
      (evidenceSource(p, ev.actor) !== "tool" ||
        p.meta?.delivery_endpoint !== task.endpoint ||
        !rolloutStages.every((id) =>
          p.meta?.stage_receipts?.some(
            (receipt) =>
              receipt.stage === id &&
              receipt.state === "completed" &&
              receipt.endpoint === task.endpoint &&
              receipt.versions.some(
                (version) => version.repo === params.repo && version.head === params.head_sha,
              ),
          ),
        ))
    )
      return;
    if (p.kind === "pr" && p.status === "pass" && (p.meta?.pr_head_oid !== params.head_sha || !p.meta.pr_url))
      return;
    if (currentWorkflow && p.kind === "pr" && p.status === "pass") {
      if (evidenceSource(p, ev.actor) !== "tool") return;
      if (p.meta?.state !== "MERGED" || p.meta.base_branch !== "main" || !isOid(p.meta.target_oid ?? "")) {
        evidence.endpoint = undefined;
        return;
      }
    }
    const endpointFloor = task.endpoint === "fat" && !rolloutStages.length ? floors.fat : 0;
    if (ev.seq >= endpointFloor && (p.status === "pass" || p.status === "fail")) {
      evidence.endpoint = p.status;
    }
  }
}

/** Only a verification execution can mark its receipt as phase-scoped. */
export function isPhaseVerificationReceipt(
  p: Pick<Payload, "kind"> & { source?: unknown; meta?: { verification_scope?: unknown } },
  actor: string,
) {
  return (
    p.kind === "verify" && actor === "tool" && p.source === "tool" && p.meta?.verification_scope === "phase"
  );
}

/** Interpret an exact receipt after the caller establishes its task, repo, branch and version. */
export function requiredEvidenceStatus(
  {
    requiredKinds,
    floors,
    specState,
  }: Pick<Context, "requiredKinds" | "floors"> & {
    specState: Pick<Context["specState"], "freeze_seq">;
  },
  ev: Pick<ReceiptEvent, "actor" | "seq">,
  p: Pick<Payload, "kind" | "status"> & { source?: unknown; meta?: { verification_scope?: unknown } },
): EvidenceResult["status"] | undefined {
  if (
    !isPhaseVerificationReceipt(p, ev.actor) &&
    p.kind &&
    requiredKinds.has(p.kind) &&
    (p.kind === "fat"
      ? ev.seq >= floors.fat
      : specState.freeze_seq !== null && ev.seq > specState.freeze_seq) &&
    (p.status === "pass" || p.status === "fail") &&
    !(EXECUTABLE_EVIDENCE.has(p.kind) && evidenceSource(p, ev.actor) === "manual") &&
    // Classify push delivery evidence by its recorded source before validating the receipt.
    !isToolPushEvidence(p, ev.actor)
  )
    return p.status;
}

/** Interpret built-in manual evidence after the caller establishes its exact version and attachment. */
export function manualEvidenceStatus(
  freezeSeq: number | null,
  ev: Pick<ReceiptEvent, "actor" | "seq">,
  p: Pick<Payload, "kind" | "status"> & { source?: unknown },
): EvidenceResult["status"] | undefined {
  if (
    p.kind === "manual" &&
    evidenceSource(p, ev.actor) === "manual" &&
    freezeSeq !== null &&
    ev.seq > freezeSeq &&
    (p.status === "pass" || p.status === "fail")
  )
    return p.status;
}

/** Fold admissible events into branch evidence and required receipt statuses, keeping event order. */
export function collectEvidence(ctx: Context) {
  const { params, ledger, waiverBinding, floors, specState } = ctx;
  const requiredRepoPath = resolve(ledger.workbenchRoot, params.repo);
  const latestRequired = new Map<string, EvidenceResult>();
  let manualFailure: string | undefined;
  const byBranch = new Map<string | null, BranchEvidence>();
  const attachedAtEvent = new Set<string>();
  for (const ev of readEvents(ctx)) {
    if (ev.event_type === "REPO_ATTACHED" || ev.event_type === "REPO_DETACHED") {
      if (ev.branch) {
        if (ev.event_type === "REPO_ATTACHED") attachedAtEvent.add(ev.branch);
        else attachedAtEvent.delete(ev.branch);
      }
      continue;
    }
    const branch =
      ev.branch ?? (attachedAtEvent.size === 1 ? (attachedAtEvent.keys().next().value ?? null) : null);
    if (params.branch && branch && branch !== params.branch) continue;
    let evidence = byBranch.get(branch);
    if (!evidence) {
      evidence = { checks: new Map() };
      byBranch.set(branch, evidence);
    }
    try {
      const p = JSON.parse(ev.payload_json) as Payload;
      if (!p.kind || !p.status || isPhaseVerificationReceipt(p, ev.actor)) continue;
      const source = evidenceSource(p, ev.actor);
      // A legacy repo alias can point to a different checkout by the time readiness reads it.
      const matchesRecordedRepo = ev.repo && resolve(ledger.workbenchRoot, ev.repo) === requiredRepoPath;
      if (matchesRecordedRepo && waiverBinding && ev.branch === waiverBinding.branch) {
        const manual = manualEvidenceStatus(specState.freeze_seq, ev, p);
        if (manual === "pass") manualFailure = undefined;
        if (manual === "fail") {
          const summary = typeof p.summary === "string" && p.summary.trim();
          manualFailure = `${params.repo}:${ev.branch} has unresolved manual/fail evidence (event #${ev.seq})${summary ? " — " + summary : ""}`;
        }
        const status = requiredEvidenceStatus(ctx, ev, p);
        if (status) latestRequired.set(p.kind, { seq: ev.seq, status });
      }
      if (EXECUTABLE_EVIDENCE.has(p.kind) && source === "manual") continue;
      recordVerification(ctx, p, ev, evidence);
      if (p.kind === "lint") {
        if (ev.seq >= floors.lint) evidence.checks.set("lint", p.status);
      } else if (p.kind === "test" || p.kind === "build") {
        if (ev.seq >= floors.test) evidence.checks.set(p.kind, p.status);
      } else if (p.kind === "hurl") {
        if (ev.seq >= floors.test) evidence.checks.set("hurl", p.status);
      }
      recordEndpoint(ctx, p, ev, evidence);
    } catch {
      // Ignore malformed payload
    }
  }

  return { byBranch, latestRequired, manualFailure };
}

/** Apply a bound child pass only where no actual parent verify result already decides the gate. */
export function recordAbsorbedVerification(ctx: Context, byBranch: Map<string | null, BranchEvidence>) {
  if (!ctx.requireFullVerification || ctx.attachments.length !== 1) return;
  const [attachment] = ctx.attachments;
  const absorptions = boundAbsorptions(ctx.ledger, attachment, ctx.specState, "verify");
  if (!absorptions.length) return;
  const branch = byBranch.get(attachment.branch) ?? { checks: new Map<string, string>() };
  if (branch.checks.has("verify")) return;
  let dir: string;
  try {
    dir = ctx.params.checkoutDir ?? resolveTaskCheckout(ctx.ledger.workbenchRoot, attachment).dir;
  } catch {
    return;
  }
  byBranch.set(attachment.branch, branch);
  const head = ctx.params.head_sha;
  const exact = absorptions.filter((entry) => entry.proof.new_head === head);
  for (const binding of exact.length ? exact.reverse() : absorptions.slice(-1)) {
    const result = absorbedVerificationAt(
      ctx.ledger,
      binding,
      ctx.specState,
      head,
      ctx.task.verification_depth,
      dir,
      ctx.instance,
    );
    if (result.inherited && result.source) {
      branch.checks.set("verify", "pass");
      branch.absorptionVerificationGap = undefined;
      branch.carriedVerification = {
        repo: attachment.repo,
        branch: attachment.branch,
        head,
        kind: "verify",
        receipt_seq: result.source.seq,
        source: "child_direct",
        child_id: binding.child.task_id,
        ...(result.waivers?.length && { waived_stages: result.waivers }),
      };
      return;
    }
    branch.absorptionVerificationGap ??= result.reason;
  }
}

/** Retain failures across branches while crediting passing evidence only to the selected attachment. */
export function summarizeBranches(
  byBranch: Map<string | null, BranchEvidence>,
  attachments: Context["attachments"],
) {
  // A detached merge must honor failures at its own SHA before trying a verified parent.
  // Positive evidence is credited only to the selected attachment or its unambiguous legacy receipts.
  const failedKinds = new Set<string>();
  const passingKinds = new Set<string>();
  let latestEndpointStatus: string | undefined;
  for (const [branch, evidence] of byBranch) {
    const eligible = attachments.length === 1 && branch === attachments[0].branch;
    for (const [kind, status] of evidence.checks) {
      // An invalidated full receipt still cannot pass. Report the actual targeted failure once.
      if (
        status === "fail" &&
        !(
          kind === "verify" &&
          evidence.verificationInvalidatedBy !== "verify" &&
          evidence.verificationInvalidatedBy &&
          evidence.checks.get(evidence.verificationInvalidatedBy) === "fail"
        )
      )
        failedKinds.add(kind);
      if (eligible && status === "pass") passingKinds.add(kind);
    }
    if (evidence.endpoint === "fail" || (eligible && latestEndpointStatus !== "fail" && evidence.endpoint)) {
      latestEndpointStatus = evidence.endpoint;
    }
  }
  const hasPassingVerify = passingKinds.size > 0;
  const hasPassingExecVerify = ["test", "build", "hurl"].some((kind) => passingKinds.has(kind));
  const hasFullReceipt = passingKinds.has("verify");

  return {
    failedKinds,
    passingKinds,
    latestEndpointStatus,
    hasPassingVerify,
    hasPassingExecVerify,
    hasFullReceipt,
  };
}
export type Summary = ReturnType<typeof summarizeBranches>;
