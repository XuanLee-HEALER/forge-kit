import type { EventRecord } from "../base/types";
import type { AdvanceDiffStat, AdvancePolicy, EvidenceAdvancement } from "./projection";

type Source = "current" | "close" | "ship";
type Checked = EvidenceAdvancement & { witness: Source };
type Unchecked = Omit<EvidenceAdvancement, "valid" | "accepted"> & {
  witness: "unchecked";
  valid: null;
  accepted: null;
};

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): value is string => typeof value === "string";
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(string);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const sequence = (value: unknown): value is number => count(value) && value > 0;
const binding = (value: unknown) => value === null || string(value);

function policy(value: unknown): value is AdvancePolicy {
  if (!object(value) || !strings(value.non_advanceable_globs)) return false;
  return value.rule === "verify"
    ? string(value.environment) && string(value.policy_sha256) && strings(value.stages)
    : value.rule === "versioned_evidence" &&
        string(value.source) &&
        value.version === "exact" &&
        count(value.evidence_floor_seq);
}

function diffStat(value: unknown): value is AdvanceDiffStat {
  return (
    object(value) && count(value.files) && count(value.added) && count(value.deleted) && count(value.binary)
  );
}

function fields(value: Record<string, unknown>) {
  return {
    ...(string(value.kind) && { kind: value.kind }),
    ...(sequence(value.freeze_seq) && { freeze_seq: value.freeze_seq }),
    ...(policy(value.policy) && { policy: value.policy }),
    ...(string(value.carried_from_sha) && { carried_from_sha: value.carried_from_sha }),
    ...(sequence(value.carried_from_seq) && { carried_from_seq: value.carried_from_seq }),
    ...(sequence(value.root_receipt_seq) && { root_receipt_seq: value.root_receipt_seq }),
    ...(sequence(value.check_seq) && { check_seq: value.check_seq }),
    ...(string(value.reason) && { reason: value.reason }),
    ...(strings(value.diff_files) && { diff_files: value.diff_files }),
    ...(diffStat(value.diff_stat) && { diff_stat: value.diff_stat }),
  };
}

/** Keep recoverable provenance when a failed proof has malformed optional fields. */
export function advancementWitness(record: EvidenceAdvancement): EvidenceAdvancement {
  const { seq, task_id, repo, branch, sha, valid, accepted, invalid_reason } = record;
  return {
    seq,
    task_id,
    repo,
    branch,
    sha,
    valid,
    accepted,
    ...(invalid_reason !== undefined && { invalid_reason }),
    ...fields({ ...record }),
  };
}

/** Check stored proof projections without invoking live verification or accepting an unchecked proof. */
export function isAdvancementWitness(value: unknown): value is EvidenceAdvancement {
  return (
    object(value) &&
    sequence(value.seq) &&
    string(value.task_id) &&
    binding(value.repo) &&
    binding(value.branch) &&
    binding(value.sha) &&
    typeof value.valid === "boolean" &&
    typeof value.accepted === "boolean" &&
    (!value.accepted || value.valid) &&
    (value.invalid_reason === undefined || string(value.invalid_reason)) &&
    Object.keys(fields(value)).length ===
      [
        "kind",
        "freeze_seq",
        "policy",
        "carried_from_sha",
        "carried_from_seq",
        "root_receipt_seq",
        "check_seq",
        "reason",
        "diff_files",
        "diff_stat",
      ].filter((key) => Object.hasOwn(value, key)).length
  );
}

function payload(event: EventRecord): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(event.payload_json);
    if (object(data)) return data;
  } catch {
    // A malformed payload still has an event identity for the history view.
  }
  return {};
}

function unverified(event: EventRecord): Unchecked {
  const { seq, task_id, repo, branch, sha } = event;
  return {
    seq,
    task_id,
    repo,
    branch,
    sha,
    ...fields(payload(event)),
    witness: "unchecked",
    valid: null,
    accepted: null,
  };
}

/** Show every append-only record, preferring current checks and then captured close and ship witnesses. */
export function advancementHistory(
  events: EventRecord[],
  checked: EvidenceAdvancement[] = [],
  source: "current" | "close" = "current",
): Array<Checked | Unchecked> {
  const proofs = new Map(
    events.filter(({ event_type }) => event_type === "EVIDENCE_ADVANCED").map((event) => [event.seq, event]),
  );
  if (!proofs.size) return [];
  const witnesses = new Map<number, Checked>();
  function capture(records: EvidenceAdvancement[], witness: Source, observedBefore = Infinity) {
    for (const record of records) {
      const event = proofs.get(record.seq);
      if (
        record.seq >= observedBefore ||
        event?.task_id !== record.task_id ||
        event.repo !== record.repo ||
        event.branch !== record.branch ||
        event.sha !== record.sha
      )
        continue;
      witnesses.set(record.seq, { ...advancementWitness(record), witness });
    }
  }
  for (const event of events) {
    if (
      event.event_type !== "SHIP_ACTION_CONFIRMED" &&
      event.event_type !== "FAST_TRACK_REDEEMED" &&
      event.event_type !== "FAST_TRACK_DEGRADED"
    )
      continue;
    const records = payload(event).evidence_advancements;
    if (Array.isArray(records)) capture(records.filter(isAdvancementWitness), "ship", event.seq);
  }
  capture(checked, source);
  return [...proofs.values()].map((event) => witnesses.get(event.seq) ?? unverified(event));
}
