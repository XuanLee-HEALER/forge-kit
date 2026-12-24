import { isOid } from "../../git/git";
import { isAdvancementWitness } from "../advancement-facts/history";
import type { EvidenceAdvancement } from "../advancement-facts/projection";
import type { AppliedReviewWaiver } from "../review-facts/risk-waivers-read";
import { isEvidenceSourceRecord, type EvidenceSourceRecord } from "./evidence-sources";

export type GateState = "unfrozen" | "in_progress" | "pass" | "fail" | "insufficient" | "not_applicable";
export type GateStage = "spec" | "review" | "verify" | "ship";
export interface GateOutcome {
  state: GateState;
  missing: string[];
}

export interface GateSnapshotSpec {
  state: "NONE" | "AMENDED" | "FROZEN" | null;
  freeze_seq: number | null;
  drift_detected: boolean;
  drifted_files: string[];
  drifted_locked_tests: string[];
}

export interface GateSnapshotAttachment {
  repo: string;
  branch: string;
  head_sha: string | null;
  freeze_seq: number | null;
  spec: GateSnapshotSpec;
  readiness: GateOutcome;
  stages: Record<GateStage, GateOutcome>;
  fat?: GateOutcome;
  recorded_review_roles: string[];
  required_review_roles: string[] | null;
  review_waivers: AppliedReviewWaiver[];
  baseline_waivers: { stage_id: string; waiver_id: string; status: "waived" }[];
  evidence_waivers: { kind: string; waiver_id: string; status: "waived" }[];
  evidence_advancements?: EvidenceAdvancement[];
  evidence_sources?: EvidenceSourceRecord[];
}

type Force = { force_incomplete: boolean; force_reason: string | null };

export interface GateSnapshot extends Force {
  captured_at: string;
  endpoint: string;
  readiness: GateOutcome;
  spec: GateSnapshotSpec;
  spec_stage: GateOutcome;
  attachments: GateSnapshotAttachment[];
}

export type ClosedGateSnapshot = Force &
  ({ status: "available"; snapshot: GateSnapshot } | { status: "missing" | "unavailable"; snapshot: null });

const states: ReadonlySet<unknown> = new Set<GateState>([
  "unfrozen",
  "in_progress",
  "pass",
  "fail",
  "insufficient",
  "not_applicable",
]);
const stages: readonly GateStage[] = ["spec", "review", "verify", "ship"];
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(nonempty);
const sequence = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Combine outcomes in gate order while retaining every distinct gap. */
export function aggregateGateOutcomes(outcomes: GateOutcome[], taskGaps: string[] = []): GateOutcome {
  const missing = new Set(taskGaps);
  for (const outcome of outcomes) for (const gap of outcome.missing) missing.add(gap);
  const precedence: GateState[] = ["fail", "insufficient", "unfrozen", "in_progress"];
  const state =
    precedence.find((state) => outcomes.some((outcome) => outcome.state === state)) ??
    (missing.size || !outcomes.length ? "insufficient" : "pass");
  return { state, missing: [...missing] };
}

function outcome(value: unknown): value is GateOutcome {
  return (
    object(value) &&
    states.has(value.state) &&
    strings(value.missing) &&
    (value.state === "pass" || value.state === "not_applicable" ? value.missing.length === 0 : true)
  );
}

function spec(value: unknown): value is GateSnapshotSpec {
  return (
    object(value) &&
    (value.freeze_seq === null || sequence(value.freeze_seq)) &&
    (value.state === "FROZEN" || value.state === "AMENDED"
      ? value.freeze_seq !== null
      : (value.state === null || value.state === "NONE") && value.freeze_seq === null) &&
    strings(value.drifted_files) &&
    strings(value.drifted_locked_tests) &&
    value.drift_detected === Boolean(value.drifted_files.length || value.drifted_locked_tests.length)
  );
}

function waivers(value: unknown, name: "kind" | "stage_id") {
  return (
    Array.isArray(value) &&
    value.every(
      (item) => object(item) && nonempty(item[name]) && nonempty(item.waiver_id) && item.status === "waived",
    )
  );
}

function reviewWaivers(value: unknown) {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        object(item) &&
        nonempty(item.waiver_id) &&
        sequence(item.review_seq) &&
        nonempty(item.role) &&
        item.status === "APPROVED" &&
        (["disposition", "risk", "reason", "revisit", "approval_seq", "effective"].every(
          (key) => item[key] === undefined,
        ) ||
          ((item.disposition === "risk_waiver"
            ? item.risk === "L3"
            : item.disposition === "wont_fix" && ["L1", "L2", "L3"].includes(String(item.risk))) &&
            nonempty(item.reason) &&
            nonempty(item.revisit) &&
            sequence(item.approval_seq) &&
            item.effective === true)),
    )
  );
}

/** Require a complete binding and forbid pass outcomes when no revision was attested. */
function attachment(value: unknown, endpoint: string): value is GateSnapshotAttachment {
  if (
    !object(value) ||
    !nonempty(value.repo) ||
    !nonempty(value.branch) ||
    !(value.head_sha === null || (typeof value.head_sha === "string" && isOid(value.head_sha))) ||
    !spec(value.spec) ||
    value.freeze_seq !== value.spec.freeze_seq ||
    !outcome(value.readiness) ||
    !object(value.stages) ||
    !strings(value.recorded_review_roles) ||
    !(value.required_review_roles === null || strings(value.required_review_roles)) ||
    !reviewWaivers(value.review_waivers) ||
    !waivers(value.baseline_waivers, "stage_id") ||
    !waivers(value.evidence_waivers, "kind")
  )
    return false;
  if (
    value.evidence_advancements !== undefined &&
    (!Array.isArray(value.evidence_advancements) ||
      !value.evidence_advancements.every(
        (record: unknown) =>
          isAdvancementWitness(record) &&
          record.repo === value.repo &&
          record.branch === value.branch &&
          (!record.accepted || (record.sha === value.head_sha && record.freeze_seq === value.freeze_seq)),
      ))
  )
    return false;
  if (
    value.evidence_sources !== undefined &&
    (!Array.isArray(value.evidence_sources) ||
      !value.evidence_sources.every(
        (record: unknown) =>
          isEvidenceSourceRecord(record) &&
          record.repo === value.repo &&
          record.branch === value.branch &&
          record.head === value.head_sha,
      ))
  )
    return false;
  const results = [value.readiness];
  for (const stage of stages) {
    const result = value.stages[stage];
    const applies = endpoint !== "investigation" && (stage !== "ship" || endpoint !== "local");
    if (!outcome(result) || (result.state === "not_applicable") === applies) return false;
    // Standalone historical ledgers may admit a development close without a freeze.
    if (
      applies &&
      value.readiness.state === "pass" &&
      result.state !== "pass" &&
      !(stage === "spec" && result.state === "unfrozen")
    )
      return false;
    results.push(result);
  }
  if ("fat" in value) {
    if (endpoint === "investigation" || !outcome(value.fat) || value.fat.state === "not_applicable")
      return false;
    results.push(value.fat);
  } else if (endpoint === "fat") return false;
  return (
    (value.readiness.state === "not_applicable") === (endpoint === "investigation") &&
    (value.head_sha !== null || results.every((result) => result.state !== "pass"))
  );
}

/** Validate the whole snapshot and bind it to the time on its TASK_CLOSED event. */
function snapshot(value: unknown, eventTs: string): value is GateSnapshot {
  if (
    !object(value) ||
    value.captured_at !== eventTs ||
    !Number.isFinite(Date.parse(eventTs)) ||
    !nonempty(value.endpoint) ||
    typeof value.force_incomplete !== "boolean" ||
    (value.force_incomplete ? !nonempty(value.force_reason) : value.force_reason !== null) ||
    !outcome(value.readiness) ||
    !spec(value.spec) ||
    !outcome(value.spec_stage) ||
    !Array.isArray(value.attachments)
  )
    return false;
  const exempt = value.endpoint === "investigation";
  if (
    (value.readiness.state === "not_applicable") !== exempt ||
    (value.spec_stage.state === "not_applicable") !== exempt ||
    (!value.attachments.length && value.readiness.state === "pass")
  )
    return false;
  const seen = new Set<string>();
  const specStages: GateOutcome[] = [];
  for (const row of value.attachments) {
    if (!attachment(row, value.endpoint)) return false;
    const key = JSON.stringify([row.repo, row.branch]);
    if (seen.has(key)) return false;
    seen.add(key);
    if (value.readiness.state === "pass" && row.readiness.state !== "pass") return false;
    specStages.push(row.stages.spec);
  }
  if (specStages.length && !exempt) {
    const expected = aggregateGateOutcomes(specStages);
    if (
      value.spec_stage.state !== expected.state ||
      value.spec_stage.missing.length !== expected.missing.length ||
      !value.spec_stage.missing.every((gap, index) => gap === expected.missing[index])
    )
      return false;
  }
  return true;
}

/** Read the selected close event without replay or live inputs. Keep legacy force fields when the snapshot is unusable. */
export function decodeGateSnapshot(payloadJson: string, eventTs: string): ClosedGateSnapshot {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    payload = null;
  }
  if (!object(payload))
    return { status: "unavailable", snapshot: null, force_incomplete: false, force_reason: null };
  const force = {
    force_incomplete: payload.force_incomplete === true,
    force_reason: nonempty(payload.force_reason) ? payload.force_reason : null,
  };
  if (!("gate_snapshot" in payload)) return { status: "missing", snapshot: null, ...force };
  const value = payload.gate_snapshot;
  return snapshot(value, eventTs) &&
    value.force_incomplete === force.force_incomplete &&
    value.force_reason === force.force_reason
    ? {
        status: "available",
        snapshot: value,
        force_incomplete: value.force_incomplete,
        force_reason: value.force_reason,
      }
    : { status: "unavailable", snapshot: null, ...force };
}
