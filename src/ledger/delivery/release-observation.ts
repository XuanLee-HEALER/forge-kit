import { lifecycleSession } from "../base/session";
import { canonicalJson, isRolloutEndpoint, sha256String, usesV05, type ReleaseObserver } from "../base/types";
import { stagePin } from "../delivery-plan/ship-actions";
import { observeStage } from "./stage-observation";
import { installedInstance } from "../../workflow/workflow-config";
import { deploymentStages, detail, checkedActions } from "../release-checks/release-inspection";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import type { RecordEvidenceParams } from "../evidence/evidence";
import type { RunbookCreateParams } from "./runbook";
import type { EventRecord, RunbookRecord } from "../base/types";
import { withImmediateTx } from "../base/transactions";

export type ReleaseWriter = ReleaseLedger & {
  recordEvidence(params: RecordEvidenceParams): EventRecord;
  createRunbook(params: RunbookCreateParams): RunbookRecord;
};

export function releaseObservers(
  ledger: ReleaseWriter,
  release: ReturnType<typeof detail>,
): ReleaseObserver[] {
  const observers: ReleaseObserver[] = [];
  for (const item of release.items) {
    const endpoint = ledger.getTask(item.task_id)!.endpoint;
    if (!isRolloutEndpoint(endpoint) || !usesV05(ledger, item.task_id)) continue;
    const cfg = installedInstance(ledger.workbenchRoot);
    const stages = deploymentStages(cfg, endpoint);
    if (endpoint === "prod" && !stages.length) continue;
    if (cfg?.delivery.value.endpoint !== endpoint)
      throw new Error("Release endpoint changed for " + item.task_id);
    if (!stages.length) throw new Error("Custom release endpoint requires a target observer: " + endpoint);
    const versions = [{ repo: item.repo, head: item.expected_head_sha }];
    for (const id of stages) {
      const stage = stagePin(ledger.workbenchRoot, id);
      const action_id = sha256String(
        canonicalJson([
          release.release_id,
          item.task_id,
          item.branch,
          item.ledger_tip,
          versions,
          endpoint,
          stage,
        ]),
      );
      observers.push({
        task_id: item.task_id,
        repo: item.repo,
        branch: item.branch,
        action_id,
        endpoint,
        stage,
        versions,
      });
    }
  }
  return observers;
}

export function latestReceipt(
  ledger: ReleaseWriter,
  id: string,
  item: ReturnType<typeof detail>["items"][number],
  observed: boolean,
  endpoint: string,
  runbook: string,
) {
  return ledger.db
    .query<
      { seq: number; status: string; observations: string | null },
      [string, string, string, string, string, number, string, string]
    >(
      `SELECT seq, json_extract(payload_json,'$.status') AS status, json_extract(payload_json,'$.meta.observations') AS observations FROM events WHERE task_id=?
     AND canonical_repo(repo)=canonical_repo(?) AND branch=? AND sha=? AND event_type='EVIDENCE_CAPTURED'
     AND json_extract(payload_json,'$.release_id')=?
     AND (?=0 OR (json_extract(payload_json,'$.source')='tool' AND json_extract(payload_json,'$.meta.delivery_endpoint')=? AND json_extract(payload_json,'$.meta.observed_runbook')=?))
     AND json_extract(payload_json,'$.kind')='prod' AND json_type(payload_json,'$.meta.action_id') IS NULL AND json_extract(payload_json,'$.status') IN ('pass','fail') ORDER BY seq DESC LIMIT 1`,
    )
    .get(
      item.task_id,
      item.repo,
      item.branch,
      item.expected_head_sha,
      id,
      Number(observed),
      endpoint,
      runbook,
    );
}

export function observeRelease(ledger: ReleaseWriter, id: string) {
  function approved() {
    const release = detail(ledger, id);
    const rb = release.runbook_id && ledger.getRunbook(release.runbook_id);
    if (
      release.status !== "APPROVED" ||
      !rb ||
      !rb.approved_at ||
      !["APPROVED", "COMPLETED"].includes(rb.status)
    )
      throw new Error("Release observation needs its approved runbook");
    const pins = checkedActions(release, rb).release_observers ?? [];
    if (!pins.length || canonicalJson(pins) !== canonicalJson(releaseObservers(ledger, release)))
      throw new Error("Missing or changed release observer bindings");
    return { pins, items: release.items, runbook_id: rb.runbook_id };
  }
  const { pins, items, runbook_id } = approved();
  const reports = items.flatMap((item) => {
    const targets = pins.filter(
      (p) => p.task_id === item.task_id && p.repo === item.repo && p.branch === item.branch,
    );
    if (!targets.length) return [];
    const latest = () => latestReceipt(ledger, id, item, true, targets[0].endpoint, runbook_id);
    const before = latest();
    const states = targets.map((pin) => {
      try {
        const fact = observeStage(ledger.workbenchRoot, pin.stage, pin.action_id, pin.endpoint, pin.versions);
        return { action_id: pin.action_id, state: fact.state };
      } catch (error) {
        return { action_id: pin.action_id, state: "unconfirmed", error: String(error) };
      }
    });
    const status: "pass" | "fail" = states.every((row) => row.state === "completed") ? "pass" : "fail";
    return [{ item, targets, latest, before, states, status }];
  });
  withImmediateTx(ledger.db, () => {
    if (approved().runbook_id !== runbook_id) throw new Error("Release runbook changed during observation");
    for (const { item, targets, latest, before, states, status } of reports) {
      const prior = latest();
      const observations = states.map(({ action_id, state }) => ({ action_id, state }));
      if (
        prior?.status === status &&
        (status === "pass" || prior.observations === canonicalJson(observations))
      )
        continue;
      if (prior?.seq !== before?.seq) throw new Error("Another observation was recorded; observe again");
      ledger.recordEvidence({
        task_id: item.task_id,
        repo: item.repo,
        branch: item.branch,
        sha: item.expected_head_sha,
        kind: "prod",
        source: "tool",
        actor: "tool",
        session_id: lifecycleSession(),
        status,
        summary:
          status === "pass" ? "Target confirmed release delivery" : "Target did not confirm release delivery",
        meta: {
          delivery_endpoint: targets[0].endpoint,
          observed_runbook: runbook_id,
          observation_ids: targets.map((p) => p.action_id),
          observations,
        },
      });
    }
  });
  const states = reports.flatMap((report) => report.states);
  const unconfirmed = states.find((row) => row.error) ?? states.find((row) => row.state !== "completed");
  if (unconfirmed)
    throw new Error(unconfirmed.error ?? "Target has not confirmed delivery for " + unconfirmed.action_id);
  return { ok: true, release_id: id, runbook_id, observations: pins.length };
}
