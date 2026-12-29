import { disclosedEvidence, type DeliveryEvidence } from "../ledger/delivery/ship-evidence";
import { latestShipWitness, hasFrozenScopePreparation } from "../ledger/domain-queries/ship-history";
import { isBoundReviewWaiver } from "../ledger/review-facts/risk-waivers-read";
import { isAdvancementWitness } from "../ledger/advancement-facts/history";
import { isEvidenceSourceRecord } from "../ledger/readiness/evidence-sources";
import { redactSecrets } from "../shared/redact";
import { findWorkbenchRoot } from "../workbench/config";
import { Ledger } from "../ledger/store";
import {
  shipReceipts as receipts,
  findExactBinding,
  envelope,
  requireChildEnvelope,
  type Envelope,
} from "../ledger/delivery/fast-track";
import { sha256String, canonicalJson } from "../ledger/base/types";
import {
  claimShipRunner,
  claimShipAction,
  confirmShipAction,
  recordShipFailure,
} from "../ledger/delivery/ship-records";
import { redeemShip } from "../ledger/delivery/ship-redemption";
import type { ExactPlan } from "../ledger/delivery-plan/ship-actions";
import { live, approvedCheckouts, checkRunbookApproval, preflight, AwaitingOperator } from "./ship-preflight";
import { resolveFrontPlan } from "./ship-plan";
import { observed, WaitingForTarget, reconcileStage, perform } from "./ship-execute";

/** Return the historical readiness witnesses captured by this envelope. */
function witnessedEvidence(ledger: Ledger, task: string, id: string) {
  function recorded(field: "evidence_advancements" | "evidence_sources" | "review_waivers") {
    const row = latestShipWitness(ledger.db, task, id, field);
    const records: unknown = row && JSON.parse(row.payload_json)[field];
    return Array.isArray(records) ? (records as unknown[]) : [];
  }
  return disclosedEvidence({
    evidenceAdvancements: recorded("evidence_advancements").filter(isAdvancementWitness),
    evidenceSources: recorded("evidence_sources").filter(isEvidenceSourceRecord),
    reviewWaivers: recorded("review_waivers").filter(isBoundReviewWaiver),
  });
}

function state(ledger: Ledger, id: string, reason?: string, evidence?: DeliveryEvidence) {
  const e = envelope(ledger, id),
    records = receipts(ledger, id);
  const proof =
    evidence !== undefined && e.status !== "REDEEMED"
      ? disclosedEvidence(evidence)
      : witnessedEvidence(ledger, e.task_id, id);
  if (e.status === "REDEEMED") return { ok: true, status: e.status, receipts: records, ...proof };
  return {
    ok: false,
    status: e.status,
    reason: { message: reason ?? e.degraded_reason ?? "Await human approval" },
    receipts: records,
    ...proof,
  };
}

function validOwner(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireRunner(ledger: Ledger, id: string) {
  const deadline = Date.now() + 120_000,
    token = String(process.pid);
  while (Date.now() < deadline) {
    const e = envelope(ledger, id);
    if (e.status !== "ACTIVE") return false;
    if (!e.run_token || !validOwner(Number(e.run_token))) {
      if (claimShipRunner(ledger, e, token)) return true;
    }
    Bun.sleepSync(100);
  }
  return false;
}

/** Execute or recover each exact action in order without moving external work into a transaction. */
function executeActions(
  ledger: Ledger,
  id: string,
  plan: ExactPlan,
  observeEvidence: (records: DeliveryEvidence) => void,
  evidence: () => DeliveryEvidence | undefined,
) {
  for (const [index, action] of plan.actions.entries()) {
    const current = envelope(ledger, id);
    if (current.status !== "ACTIVE") return state(ledger, id, undefined, evidence());
    let { dirs, ...observedEvidence } = preflight(ledger, current, undefined, observeEvidence);
    const hash = sha256String(canonicalJson(action));
    const claim = claimShipAction(ledger, current, index, hash, process.pid);
    if (claim?.action_hash && claim.action_hash !== hash) throw new Error("Receipt action hash mismatch");
    if (claim?.status === "confirmed") continue;
    let observation: string | null;
    if (claim) {
      if (validOwner(claim.owner_pid)) {
        const deadline = Date.now() + 60_000;
        while (
          Date.now() < deadline &&
          validOwner(claim.owner_pid) &&
          envelope(ledger, id).status === "ACTIVE" &&
          receipts(ledger, id).find((r) => r.action_index === index)?.status === "claimed"
        )
          Bun.sleepSync(100);
        if (receipts(ledger, id).find((r) => r.action_index === index)?.status === "confirmed") continue;
        if (validOwner(claim.owner_pid) || envelope(ledger, id).status !== "ACTIVE")
          return state(ledger, id, "Action claimed; inspect receipts", evidence());
      }
      if (action.kind === "push")
        throw new Error(
          "Uncertain fast-forward outcome for a claimed push; inspect the remote and recover manually",
        );
      observation =
        action.kind === "stage"
          ? reconcileStage(ledger, current, action, plan, index)
          : observed(ledger, current, action, dirs);
      if (!observation && action.kind === "pr")
        throw new AwaitingOperator(
          "Manual merge or target confirmation required for " +
            action.url +
            " (base " +
            action.baseOid +
            ", head " +
            action.head +
            "). The PR remains open after the original submission.",
        );
      if (!observation)
        throw new Error(
          "Uncertain outcome for a claimed item; inspect target and receipts before manual recovery",
        );
    } else {
      ({ dirs, ...observedEvidence } = preflight(ledger, envelope(ledger, id), undefined, observeEvidence));
      observation = perform(ledger, current, action, dirs, index, plan);
    }
    confirmShipAction(ledger, current, index, hash, observation, plan, observedEvidence);
  }
}

/** Check the existing authority before a run can claim its runner or alter the envelope. */
function qualifyShip(ledger: Ledger, initial: Envelope) {
  const id = initial.envelope_id;
  // Pre-scope envelopes without a registered exact plan never acquire new authority.
  let binding: ReturnType<typeof findExactBinding>;
  try {
    binding = findExactBinding(ledger, id);
  } catch (error) {
    return { blocked: state(ledger, id, error instanceof Error ? error.message : String(error)) };
  }
  if (!binding) {
    const prepared = hasFrozenScopePreparation(ledger.db, initial.task_id, id);
    if (!prepared)
      return {
        blocked: {
          ok: false,
          status: initial.status,
          reason: {
            message: "Legacy envelope has no exact binding. Register a new plan and request human approval.",
          },
          receipts: receipts(ledger, id),
        },
      };
  }
  if (initial.status !== "ACTIVE") return { blocked: state(ledger, id) };
  // A wrong session cannot revoke another session's approved envelope.
  try {
    live(initial);
  } catch (err) {
    if (Date.parse(initial.expires_at!) > Date.now()) return { blocked: state(ledger, id, String(err)) };
  }
  try {
    requireChildEnvelope(ledger, initial);
  } catch (err) {
    return { blocked: state(ledger, id, err instanceof Error ? err.message : String(err)) };
  }
  return { binding };
}

export function shipCli(cmd: "run" | "evaluate", values: { envelope?: string; dryRun?: boolean }) {
  if (!values.envelope) throw new Error("Missing --envelope");
  const id = values.envelope,
    ledger = new Ledger(findWorkbenchRoot());
  try {
    const initial = envelope(ledger, id);
    const qualification = qualifyShip(ledger, initial);
    if (qualification.blocked) return qualification.blocked;
    const { binding } = qualification;
    const execute = cmd === "run" && !values.dryRun;
    let expectedToken: string | null = null;
    let evidence: DeliveryEvidence | undefined;
    const observeEvidence = (records: DeliveryEvidence) => {
      evidence = records;
    };
    try {
      if (execute) {
        if (!acquireRunner(ledger, id)) return state(ledger, id);
        expectedToken = String(process.pid);
      }
      const candidate = resolveFrontPlan(ledger, envelope(ledger, id), execute, observeEvidence);
      const preview = preflight(ledger, envelope(ledger, id), candidate, observeEvidence);
      const { plan } = preview;
      if (cmd === "evaluate" || values.dryRun)
        return { ok: true, status: "ELIGIBLE", plan, ...disclosedEvidence(preview) };
      const interrupted = executeActions(ledger, id, plan, observeEvidence, () => evidence);
      if (interrupted) return interrupted;
      const { verifiedMerges } = preflight(ledger, envelope(ledger, id), undefined, observeEvidence);
      return redeemShip(
        ledger,
        id,
        expectedToken,
        plan,
        verifiedMerges,
        (current) => {
          const { pins, ...observedEvidence } = approvedCheckouts(ledger, current, plan, observeEvidence);
          return { pins, evidence: observedEvidence };
        },
        checkRunbookApproval,
        () => state(ledger, id, undefined, evidence),
      );
    } catch (err) {
      if (!execute && !binding)
        return state(ledger, id, err instanceof Error ? err.message : String(err), evidence);
      return recordShipFailure(
        ledger,
        initial,
        expectedToken,
        err instanceof AwaitingOperator
          ? { kind: "operator", message: err.message }
          : err instanceof WaitingForTarget
            ? { kind: "target", message: err.message, index: err.index, token: String(process.pid) }
            : { kind: "failed" },
        () => redactSecrets(err instanceof Error ? err.message : String(err)),
        evidence,
        (reason) => state(ledger, id, reason, evidence),
      );
    }
  } finally {
    ledger.closeDb();
  }
}
