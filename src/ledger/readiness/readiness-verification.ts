import { verificationRetries } from "../../verification-contracts/verification-retries";
import {
  fullReceiptInvalidation,
  incrementalReceiptVerifier,
  incrementalNarrowingVerifier,
  receiptStructurallyValid,
} from "../domain-queries/incremental-verification";
import { resolve } from "node:path";
import { evidenceSource } from "../base/types";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  hasVerificationSelection,
  hasReuseReference,
  verificationReceiptStages,
  verificationStageFacts,
} from "../../verification-contracts/verification-receipt";
import {
  waivedStageTargetedReceipt,
  waiverReferenceValid,
  type WaiverReceipt,
} from "../review-facts/baseline-waivers-read";
import type { Context } from "./readiness-context";
import type { BranchEvidence, Payload, ReceiptEvent } from "./readiness-evidence-types";

/** Apply an eligible verification receipt with its policy and waiver checks to the branch record. */
export function recordVerification(ctx: Context, p: Payload, ev: ReceiptEvent, evidence: BranchEvidence) {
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
    p.meta?.verification_profile === ctx.profile &&
    ev.actor === "tool" &&
    evidenceSource(p, ev.actor) === "tool" &&
    ev.seq >= Math.max(floors.lint, floors.test, (specState.freeze_seq ?? 0) + 1)
  ) {
    const meta = currentVerificationMeta(p.meta, params.task_id, specState.freeze_seq, false, ctx.profile);
    if (meta) {
      const policy = expectedPolicy(meta.environment);
      const incrementalContext =
        ctx.instance && ctx.attachments.length === 1 && ev.branch === ctx.attachments[0].branch
          ? {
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
              profile: ctx.profile,
            }
          : undefined;
      const expectation = {
        alwaysStages: new Set(
          verification?.stages.filter((id) => ctx.instance?.stages.get(id)?.value.always),
        ),
        acceptsNarrowing:
          incrementalContext && incrementalNarrowingVerifier(ledger, incrementalContext, meta),
        conditional: ctx.conditional,
        retries: ctx.instance && verificationRetries(ctx.instance.stages),
        dependencies:
          ctx.instance &&
          new Map([...ctx.instance.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
        failFast: verification?.fail_fast,
        acceptsReuse: incrementalContext && incrementalReceiptVerifier(ledger, incrementalContext, meta),
        selection:
          policy !== undefined && policy === meta.policy_sha256 && hasVerificationSelection(meta)
            ? ctx.expectedVerificationSelection(meta.selection_version === 2 ? 2 : 1, meta.environment)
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
          if (ctx.profile !== undefined || !waiverBinding || ev.branch !== waiverBinding.branch) return false;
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
      if (ctx.profile !== undefined && status === undefined) status = "fail";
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
            profile: ctx.profile,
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
                profile: ctx.profile,
              },
              ev.seq,
            ));
        const executedResults =
          referencesValid &&
          eligibleStages &&
          verificationStageFacts(p.status, meta, eligibleStages, expectation);
        evidence.hasWaivableVerificationFailure =
          ctx.profile === undefined &&
          meta.narrowed_stages === undefined &&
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
