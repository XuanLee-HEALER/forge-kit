import { disclosedEvidence, type DeliveryEvidence } from "./ship-evidence";
import { nowIso } from "../base/types";
import { withImmediateTx } from "../base/transactions";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import type { ExactPlan } from "../delivery-plan/ship-actions";
import { envelope, type Envelope, shipReceipts, trackEvent } from "./fast-track";

/** Claim the active envelope only if its observed runner is unchanged. */
export function claimShipRunner(ledger: ReleaseLedger, current: Envelope, token: string) {
  return !!ledger.db
    .query(
      "UPDATE fast_track_envelopes SET run_token=? WHERE envelope_id=? AND status='ACTIVE' AND run_token IS ?",
    )
    .run(token, current.envelope_id, current.run_token).changes;
}

/** Persist the first action claim and its audit event atomically, or return the existing receipt. */
export function claimShipAction(
  ledger: ReleaseLedger,
  current: Envelope,
  index: number,
  hash: string,
  ownerPid: number,
) {
  const id = current.envelope_id;
  return withImmediateTx(ledger.db, () => {
    const old = shipReceipts(ledger, id).find((r) => r.action_index === index);
    if (old) return old;
    if (envelope(ledger, id).status !== "ACTIVE") throw new Error("Authorization is no longer active");
    ledger.db
      .query(
        "INSERT INTO ship_action_receipts(envelope_id,action_index,action_hash,status,owner_pid,created_at) VALUES (?,?,?,'claimed',?,?)",
      )
      .run(id, index, hash, ownerPid, nowIso());
    trackEvent(ledger, current, "SHIP_ACTION_CLAIMED", { index, hash });
    return null;
  });
}

/** Confirm a claimed action and record its readiness witnesses in the same transaction. */
export function confirmShipAction(
  ledger: ReleaseLedger,
  current: Envelope,
  index: number,
  hash: string,
  observation: string | null,
  plan: ExactPlan,
  evidence: DeliveryEvidence,
) {
  withImmediateTx(ledger.db, () => {
    if (
      ledger.db
        .query(
          "UPDATE ship_action_receipts SET status='confirmed',confirmed_at=?,observation=? WHERE envelope_id=? AND action_index=? AND status='claimed'",
        )
        .run(nowIso(), observation, current.envelope_id, index).changes
    )
      trackEvent(ledger, current, "SHIP_ACTION_CONFIRMED", {
        index,
        hash,
        observation,
        endpoint: plan.endpoint,
        versions: plan.pins,
        ...disclosedEvidence(evidence, true),
      });
  });
}

type ShipFailure =
  | { kind: "operator"; message: string }
  | { kind: "target"; message: string; index: number; token: string }
  | { kind: "failed" };

/** Resolve a failure only for the same active runner, then return its consistent projected state. */
export function recordShipFailure<T>(
  ledger: ReleaseLedger,
  initial: Envelope,
  expectedToken: string | null,
  failure: ShipFailure,
  failureReason: () => string,
  evidence: DeliveryEvidence | undefined,
  state: (reason?: string) => T,
): T {
  const id = initial.envelope_id;
  return withImmediateTx(ledger.db, () => {
    const current = envelope(ledger, id);
    const reason = failureReason();
    if (current.status !== "ACTIVE") return state();
    // Evaluation may fail after an executor has claimed its first external action.
    if (current.run_token !== expectedToken) return state(reason);
    if (failure.kind === "operator") {
      if (expectedToken)
        ledger.db
          .query(
            "UPDATE ship_action_receipts SET owner_pid=0 WHERE envelope_id=? AND owner_pid=? AND status='claimed'",
          )
          .run(id, Number(expectedToken));
      ledger.db
        .query("UPDATE fast_track_envelopes SET run_token=NULL WHERE envelope_id=? AND run_token IS ?")
        .run(id, expectedToken);
      return state(failure.message);
    }
    if (failure.kind === "target") {
      ledger.db
        .query(
          "UPDATE ship_action_receipts SET owner_pid=0 WHERE envelope_id=? AND action_index=? AND status='claimed'",
        )
        .run(id, failure.index);
      ledger.db
        .query(
          "UPDATE fast_track_envelopes SET run_token=NULL WHERE envelope_id=? AND status='ACTIVE' AND run_token=?",
        )
        .run(id, failure.token);
      return state(failure.message);
    }
    const status = Date.parse(current.expires_at!) <= Date.now() ? "EXPIRED" : "DEGRADED";
    if (
      ledger.db
        .query(
          "UPDATE fast_track_envelopes SET status=?,degraded_reason=?,updated_at=? WHERE envelope_id=? AND status='ACTIVE' AND run_token IS ?",
        )
        .run(status, reason, nowIso(), id, expectedToken).changes
    )
      trackEvent(ledger, initial, "FAST_TRACK_DEGRADED", { reason, ...disclosedEvidence(evidence, true) });
    return state();
  });
}
