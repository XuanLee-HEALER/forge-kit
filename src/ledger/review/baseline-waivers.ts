import { verificationRetries } from "../../verification-contracts/verification-retries";
import {
  incrementalReceiptVerifier,
  receiptStructurallyValid,
} from "../domain-queries/incremental-verification";
import type { ApprovalCheck } from "../base/approval-facts";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";
import { sha256BoundedFile } from "../../shared/hash";
import { hasConditionalVerificationStages } from "../../verification-contracts/stage-selection";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import { parserInputBytes } from "../../verification-runtime/failure-parser/failure-parser";
import { redactSecrets } from "../../shared/redact";
import { validFailureFingerprint } from "../../verification-contracts/verification-fingerprint";
import { recordedFailureFingerprint } from "../../verification-runtime/receipts/verification-log-evidence";
import {
  currentVerificationMeta,
  hasReuseReference,
  hasVerificationSelection,
  verificationReceiptStages,
  verificationStageFacts,
  type FullVerificationMeta,
} from "../../verification-contracts/verification-receipt";
import { lockedFailureParser, verificationPolicy } from "../../workflow/workflow-config";
import { cleanCheckout, executionSnapshot } from "../delivery-checks/execution";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import type { LedgerReader } from "../base/types";

import {
  listWaivers,
  matchesWaiverBinding,
  waiverEvidence,
  type Binding,
  type WaiverTarget,
} from "../review-facts/baseline-waivers-read";

export {
  listWaivers,
  targetedTestReceipt,
  waiverForEvidence,
  waiverForStage,
  waiverIdPattern,
  waiverReferenceValid,
  waivedStageTargetedReceipt,
  type WaiverReceipt,
} from "../review-facts/baseline-waivers-read";

function appendWaiver(
  ledger: LedgerReader,
  binding: Binding,
  target: WaiverTarget,
  reason: string,
  session?: string,
) {
  const { task_id, repo, branch, head, freeze_seq } = binding;
  const now = new Date();
  const date = String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
  for (let attempt = 0; attempt < 100; attempt++) {
    const waiver_id = "bw-" + date + "-" + randomBytes(2).toString("hex");
    if (listWaivers(ledger, { id: waiver_id }).length) continue;
    appendEventInTx(ledger.db, {
      task_id,
      event_type: "BASELINE_WAIVER_CREATED",
      actor: "agent",
      session_id: session,
      repo,
      branch,
      sha: head,
      payload: { waiver_id, repo, branch, head, freeze_seq, ...target, reason },
    });
    return listWaivers(ledger, { id: waiver_id })[0];
  }
  throw new Error("Could not allocate a unique baseline waiver ID");
}

type CreateWaiver = { task: string; repo: string; sha: string; reason: string; session?: string } & (
  | { stage: string; evidence?: never; baselineLog?: string }
  | { evidence: string; stage?: never; baselineLog?: never }
);

export function createWaiver(ledger: LedgerReader, params: CreateWaiver) {
  const reason = redactSecrets(params.reason.trim());
  if (!reason) throw new Error("A baseline waiver requires a non-empty --reason");
  return withImmediateTx(ledger.db, () => {
    const snap = executionSnapshot(ledger, params);
    if (!snap.freeze_seq || snap.head !== params.sha)
      throw new Error("Baseline waiver requires the frozen task's current full HEAD");
    const config = resolveInstance(ledger.workbenchRoot);
    const selection = resolveVerificationForRepo(config, snap.repo);
    if (params.evidence !== undefined) {
      if (!selection.required_evidence.includes(params.evidence))
        throw new Error("Evidence kind is not configured for " + snap.repo + ": " + params.evidence);
      return appendWaiver(ledger, snap, { evidence_kind: params.evidence }, reason, params.session);
    }
    const { max_parser_input_mb } = selection;
    const maxInputBytes = parserInputBytes(max_parser_input_mb);
    const inputLimit = ` exceeds the parser input limit (${max_parser_input_mb} MiB from max_parser_input_mb)`;
    const baselineLogDigest =
      params.baselineLog === undefined
        ? undefined
        : sha256BoundedFile(resolve(params.baselineLog), maxInputBytes);
    if (baselineLogDigest === null) throw new Error("Baseline log must be a readable regular file");
    if (baselineLogDigest === "over_limit") throw new Error("Baseline log" + inputLimit);
    const stageId = params.stage;
    if (!selection.stages.includes(stageId))
      throw new Error("Stage is not configured for " + snap.repo + ": " + stageId);
    const parser = config.stages.get(stageId)!.value.failure_parser;
    const policies = new Map<string, string>();
    const conditional = hasConditionalVerificationStages(config, selection.stages);

    for (const row of waiverEvidence(ledger, snap, "verify", Math.max(snap.floors.lint, snap.floors.test))) {
      const payload = JSON.parse(row.payload_json) as { status: string; meta?: FullVerificationMeta };
      const meta = currentVerificationMeta(payload.meta, snap.task_id, snap.freeze_seq);
      const environment = meta?.environment;
      if (
        !meta ||
        meta.verification_profile !== undefined ||
        meta.narrowed_stages !== undefined ||
        (meta.selection_version !== 2 &&
          selection.stages.some((id) => config.stages.get(id)?.value.exclude_globs)) ||
        meta.startup_failure ||
        meta.failed_phase ||
        (environment !== "isolated" && environment !== selection.environment)
      )
        continue;
      if (!policies.has(environment))
        policies.set(
          environment,
          verificationPolicy(ledger.workbenchRoot, snap.repo, snap.head, config, environment, snap.dir),
        );
      const policy = policies.get(environment)!;
      if (meta.policy_sha256 !== policy || !Array.isArray(meta.stages)) continue;
      const expectation = {
        retries: verificationRetries(config.stages),
        acceptsReuse: incrementalReceiptVerifier(
          ledger,
          {
            task: snap.task_id,
            repo: snap.repo,
            branch: snap.branch,
            head: snap.head,
            base: snap.base,
            dir: snap.dir,
            freeze: snap.freeze_seq,
            floors: snap.floors,
            before: row.seq,
            config,
          },
          meta,
        ),
        dependencies: new Map([...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
        failFast: selection.fail_fast,
        conditional,
        selection: hasVerificationSelection(meta)
          ? verificationSelection(snap.dir, snap.base, snap.head, config, selection.stages, undefined, {
              root: ledger.workbenchRoot,
              repo: snap.repo,
              settings: selection,
              version: meta.selection_version === 2 ? 2 : 1,
              environment,
            }).receipt
          : undefined,
      };
      if (
        meta.stages.some((result) => result && hasReuseReference(result)) &&
        !receiptStructurallyValid(
          ledger,
          {
            task: snap.task_id,
            repo: snap.repo,
            branch: snap.branch,
            head: snap.head,
            base: snap.base,
            dir: snap.dir,
            freeze: snap.freeze_seq,
            floors: snap.floors,
            before: row.seq + 1,
            config,
          },
          row.seq,
        )
      )
        continue;
      const executedStages = verificationReceiptStages(meta, selection.stages, expectation);
      if (!executedStages?.includes(stageId) || payload.status !== "fail") continue;
      const stage = verificationStageFacts(payload.status, meta, executedStages, expectation)?.find(
        (stage) => stage?.stage === stageId,
      );
      if (stage?.termination !== "" || !Number.isInteger(stage?.exit_code) || stage.exit_code === 0) break;
      const parserFailure =
        "Cannot reproduce the failure fingerprint for stage " +
        stageId +
        ". Stages with a failure_parser require a matching fingerprint from verification and log replay. " +
        "Check the parser configuration and sandbox availability. See forge instance contract failure_parser";

      const fingerprint = recordedFailureFingerprint(
        ledger.workbenchRoot,
        snap.task_id,
        stage,
        (checkout) => {
          if (!parser) return;
          if (!validFailureFingerprint(stage.failure_fingerprint)) throw new Error(parserFailure);
          const recordedCheckout = lstatSync(checkout, { throwIfNoEntry: false });
          const executionDir = recordedCheckout ? checkout : snap.dir;
          if (executionDir !== snap.dir) {
            if (!recordedCheckout?.isDirectory()) throw new Error("Invalid recorded verification checkout");
            cleanCheckout(executionDir);
          }
          return lockedFailureParser(
            ledger.workbenchRoot,
            snap.repo,
            snap.head,
            config,
            environment,
            stageId,
            snap.dir,
            executionDir,
            policy,
          );
        },
        maxInputBytes,
      );
      if (fingerprint === "over_limit")
        throw new Error("Official failed verification log for stage " + stageId + inputLimit);
      if (parser && !fingerprint) throw new Error(parserFailure);
      return appendWaiver(
        ledger,
        snap,
        {
          stage_id: stageId,
          policy_sha256: policy,
          environment,
          failure_seq: row.seq,
          ...(baselineLogDigest && { baseline_log_sha256: baselineLogDigest }),
          ...(fingerprint && { failure_fingerprint: fingerprint }),
        },
        reason,
        params.session,
      );
    }
    throw new Error(
      "No executed failed full verification stage matches the current task, HEAD, freeze and policy",
    );
  });
}

/** Reuse the existing live eligibility checks for the read-only projection and prompt transaction. */
export function validateBaselineWaiverApproval(
  ledger: LedgerReader,
  waiver: ReturnType<typeof listWaivers>[number],
) {
  const attachment = ledger
    .getTaskRepos(waiver.task_id)
    .find((row) => row.repo === waiver.repo && row.branch === waiver.branch);
  if (!attachment) throw new Error("Baseline waiver attachment changed");
  const checkout = resolveTaskCheckout(ledger.workbenchRoot, attachment);
  const snap = executionSnapshot(ledger, { task: waiver.task_id, repo: waiver.repo, cwd: checkout.dir });
  if (!matchesWaiverBinding(waiver, snap))
    throw new Error("Baseline waiver HEAD or frozen specification changed");
  const config = resolveInstance(ledger.workbenchRoot);
  const selection = resolveVerificationForRepo(config, snap.repo);
  if (waiver.evidence_kind !== undefined) {
    if (!selection.required_evidence.includes(waiver.evidence_kind))
      throw new Error("Evidence kind is no longer configured for " + snap.repo + ": " + waiver.evidence_kind);
  } else {
    const environment = waiver.environment;
    if (environment !== "isolated" && environment !== selection.environment)
      throw new Error(
        `Baseline waiver environment mismatch: recorded=${environment} current=${selection.environment}`,
      );
    if (!selection.stages.includes(waiver.stage_id))
      throw new Error(
        `Baseline waiver stage no longer configured: stage_id=${waiver.stage_id} repo=${snap.repo}`,
      );
    const current = verificationPolicy(
      ledger.workbenchRoot,
      snap.repo,
      snap.head,
      config,
      environment,
      snap.dir,
    );
    if (current !== waiver.policy_sha256)
      throw new Error(
        `Baseline waiver verification policy changed: recorded=${waiver.policy_sha256} current=${current}`,
      );
  }
}

export function approveWaiverFromPrompt(
  ledger: LedgerReader,
  id: string,
  session: string,
  check?: ApprovalCheck,
) {
  if (!session || /[\x00-\x1f\x7f]/.test(session))
    throw new Error("Baseline waiver approval requires a valid session");
  return withImmediateTx(ledger.db, () => {
    const waiver = listWaivers(ledger, { id })[0];
    if (!waiver || waiver.status !== "PENDING") throw new Error("Baseline waiver is not PENDING: " + id);
    validateBaselineWaiverApproval(ledger, waiver);
    check?.("baseline_waiver", waiver, ledger.db);
    appendEventInTx(ledger.db, {
      task_id: waiver.task_id,
      event_type: "BASELINE_WAIVER_APPROVED",
      actor: "human",
      session_id: session,
      repo: waiver.repo,
      branch: waiver.branch,
      sha: waiver.head,
      payload: { waiver_id: id, created_seq: waiver.created_seq },
    });
    return listWaivers(ledger, { id })[0];
  });
}

export function revokeWaiver(ledger: LedgerReader, id: string, session?: string, reason?: string) {
  return withImmediateTx(ledger.db, () => {
    const waiver = listWaivers(ledger, { id })[0];
    if (!waiver) throw new Error("Baseline waiver not found: " + id);
    if (waiver.status !== "REVOKED")
      appendEventInTx(ledger.db, {
        task_id: waiver.task_id,
        event_type: "BASELINE_WAIVER_REVOKED",
        actor: "agent",
        session_id: session,
        repo: waiver.repo,
        branch: waiver.branch,
        sha: waiver.head,
        payload: {
          waiver_id: id,
          created_seq: waiver.created_seq,
          ...(reason === undefined ? {} : { reason: redactSecrets(reason.trim()) }),
        },
      });
    return listWaivers(ledger, { id })[0];
  });
}
