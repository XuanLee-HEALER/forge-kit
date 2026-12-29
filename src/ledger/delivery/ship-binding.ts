import type { Database } from "bun:sqlite";
import { withImmediateTx } from "../base/transactions";
import type { RunbookRecord } from "../base/types";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import type { ExactPlan } from "../delivery-plan/ship-actions";
import type { RunbookCreateParams } from "./runbook-create";
import { envelope, trackEvent, type Envelope } from "./fast-track";

/** Detect an existing exact binding even when its stored fields are incomplete. */
export function hasExactShipBinding(db: Database, id: string) {
  return !!db.query("SELECT runbook_id FROM exact_ship_envelopes WHERE envelope_id=?").get(id);
}

/** Register and approve the concrete plan under the frozen envelope in a single transaction. */
export function bindFrozenShipPlan(
  ledger: ReleaseLedger & { createRunbook(params: RunbookCreateParams): RunbookRecord },
  e: Envelope,
  stages: string[],
  prs: { repo: string; number: number }[],
  checkApproval: (current: Envelope) => void,
  checkCandidate: (plan: ExactPlan) => ExactPlan,
) {
  withImmediateTx(ledger.db, () => {
    checkApproval(envelope(ledger, e.envelope_id));
    if (ledger.db.query("SELECT 1 FROM exact_ship_envelopes WHERE envelope_id=?").get(e.envelope_id)) return;
    const rb = ledger.createRunbook({
      task_id: e.task_id,
      title: "Realize frozen scope " + e.envelope_id,
      exact_stages: stages,
      actions: { prs },
    });
    const plan: ExactPlan = JSON.parse(rb.actions_json).exact;
    checkCandidate(plan);
    ledger.db
      .query(
        "UPDATE runbooks SET status='APPROVED',approved_session_id=?,approved_at=?,expires_at=? WHERE runbook_id=?",
      )
      .run(e.approved_session_id, e.approved_at, e.expires_at, rb.runbook_id);
    ledger.db
      .query("INSERT INTO exact_ship_envelopes(envelope_id,runbook_id,actions_hash,endpoint) VALUES(?,?,?,?)")
      .run(e.envelope_id, rb.runbook_id, rb.actions_hash, plan.endpoint);
    trackEvent(ledger, e, "SHIP_PLAN_BOUND", {
      runbook_id: rb.runbook_id,
      actions_hash: rb.actions_hash,
      endpoint: plan.endpoint,
    });
  });
}
