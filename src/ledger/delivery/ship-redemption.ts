import { disclosedEvidence, type DeliveryEvidence } from "./ship-evidence";
import { lifecycleSession } from "../base/session";
import { canonicalJson, nowIso, sha256String, type RunbookRecord, type EventRecord } from "../base/types";
import { withImmediateTx } from "../base/transactions";
import type { RecordEvidenceParams } from "../evidence/evidence";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import type { ExactPlan, ShipAction } from "../delivery-plan/ship-actions";
import { envelope, exactRunbook, shipReceipts as receipts, trackEvent, type Envelope } from "./fast-track";

type RedemptionLedger = ReleaseLedger & { recordEvidence(params: RecordEvidenceParams): EventRecord };
type PrAction = Extract<ShipAction, { kind: "pr" }>;

/** Revalidate and redeem the exact plan, its receipts, and evidence as one transaction. */
export function redeemShip<T>(
  ledger: RedemptionLedger,
  id: string,
  expectedToken: string | null,
  plan: ExactPlan,
  verifiedMerges: ReadonlyMap<string, { oid: string; targetOid: string }>,
  approved: (current: Envelope) => { pins: ExactPlan["pins"]; evidence: DeliveryEvidence },
  checkApproval: (runbook: RunbookRecord, current: Envelope) => void,
  state: () => T,
): T {
  return withImmediateTx(ledger.db, () => {
    const current = envelope(ledger, id);
    if (current.status !== "ACTIVE") return state();
    if (current.run_token !== expectedToken) throw new Error("Delivery runner changed before confirmation");
    const { pins, evidence } = approved(current);
    const exact = exactRunbook(ledger, current);
    checkApproval(exact.rb, current);
    if (canonicalJson(pins) !== canonicalJson(plan.pins))
      throw new Error("Approved checkout changed before confirmation");
    if (canonicalJson(exact.plan) !== canonicalJson(plan))
      throw new Error("Approved plan changed before confirmation");
    const rb = exact.rb;
    const allReceipts = receipts(ledger, id);
    if (
      allReceipts.length !== plan.actions.length ||
      plan.actions.some((action, index) => {
        const receipt = allReceipts[index];
        return (
          receipt?.action_index !== index ||
          receipt.status !== "confirmed" ||
          receipt.action_hash !== sha256String(canonicalJson(action))
        );
      })
    )
      throw new Error("Missing or changed delivery receipts");
    const versions = plan.pins.map(({ repo, head }) => ({ repo, head }));
    const stageReceipts = plan.actions.flatMap((action, index) => {
      if (action.kind !== "stage") return [];
      const fact = { state: "completed", action_id: id + "/" + index, endpoint: plan.endpoint, versions };
      const receipt = allReceipts.find((row) => row.action_index === index && row.status === "confirmed");
      if (receipt?.observation !== canonicalJson(fact))
        throw new Error("Missing completed target receipt for " + action.stage);
      return [{ stage: action.stage, ...fact }];
    });
    const now = nowIso();
    ledger.db
      .query(
        "UPDATE fast_track_envelopes SET status='REDEEMED',redeemed_at=?,updated_at=?,redeemed_runbook_id=? WHERE envelope_id=?",
      )
      .run(now, now, rb.runbook_id, id);
    ledger.db
      .query("UPDATE runbooks SET status='COMPLETED',completed_at=? WHERE runbook_id=?")
      .run(now, rb.runbook_id);
    for (const pin of plan.pins) {
      if (plan.endpoint === "push") {
        const index = plan.actions.findIndex((a) => a.kind === "push" && a.repo === pin.repo);
        const action = plan.actions[index];
        const receipt = allReceipts.find((r) => r.action_index === index);
        if (action?.kind !== "push" || receipt?.observation !== action.head)
          throw new Error("Missing fast-forward receipt");
        ledger.recordEvidence({
          task_id: current.task_id,
          repo: pin.repo,
          branch: pin.branch,
          sha: pin.head,
          kind: "prod",
          status: "pass",
          source: "tool",
          actor: "tool",
          session_id: lifecycleSession(),
          summary: "Verified remote fast-forward",
          meta: {
            runbook_id: rb.runbook_id,
            envelope_id: id,
            delivery_endpoint: plan.endpoint,
            remote: action.remote,
            ref: action.ref,
            old_sha: action.baseOid,
            new_sha: receipt.observation,
          },
        });
        continue;
      }
      const meta: Record<string, unknown> = {
        runbook_id: rb.runbook_id,
        envelope_id: id,
        delivery_endpoint: plan.endpoint,
      };
      const pr = plan.actions.find((a): a is PrAction => a.kind === "pr" && a.repo === pin.repo);
      if (pr) {
        const merge = verifiedMerges.get(pin.repo);
        if (!merge) throw new Error("Missing independent remote PR merge receipt");
        Object.assign(meta, {
          pr_url: pr.url,
          pr_head_oid: pr.head,
          base_branch: pr.base,
          merge_commit: merge.oid,
          target_oid: merge.targetOid,
          state: "MERGED",
        });
        ledger.recordEvidence({
          task_id: current.task_id,
          repo: pin.repo,
          branch: pin.branch,
          sha: pin.head,
          kind: "pr",
          status: "pass",
          source: "tool",
          actor: "tool",
          session_id: lifecycleSession(),
          summary: "Verified remote PR merge",
          meta,
        });
      }
      if (current.target_endpoint === "prod") {
        ledger.db
          .query(
            "UPDATE task_repos SET head_sha=? WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=?",
          )
          .run(pin.head, current.task_id, pin.repo, pin.branch);
        ledger.recordEvidence({
          task_id: current.task_id,
          repo: pin.repo,
          branch: pin.branch,
          sha: pin.head,
          kind: "prod",
          status: "pass",
          source: "tool",
          actor: "tool",
          session_id: lifecycleSession(),
          summary: "Confirmed exact delivery steps",
          meta: { ...meta, stage_receipts: stageReceipts },
        });
      }
    }
    trackEvent(ledger, current, "FAST_TRACK_REDEEMED", {
      runbook_id: rb.runbook_id,
      endpoint: plan.endpoint,
      versions: plan.pins,
      ...disclosedEvidence(evidence, true),
    });
    return state();
  });
}
