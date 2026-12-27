import { isOid } from "../../git/git";
import type { EventRecord } from "../base/types";
import type {
  CheckpointTarget,
  PhaseCheckpointed,
  PhaseDescription,
  PhasePivoted,
  PhaseStarted,
  PhaseTarget,
} from "./phase-types";

/** Require nonempty trimmed textual values at the phase command/event boundary. */
export function phaseText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Phase ${label} must be nonempty`);
  return value.trim();
}
/** Preserve the exact repository and branch identity while rejecting absent identifiers. */
export function phaseIdentity(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.length) throw new Error(`Phase ${label} must be nonempty`);
  return value;
}
export function phaseId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value))
    throw new Error("Invalid phase ID: use ASCII [A-Za-z0-9][A-Za-z0-9_-]*, e.g. p1 or phase_2");
  return value;
}
export function phaseTexts(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid phase ${label} list`);
  return value.map((item) => phaseText(item, label));
}
export function phaseSeq(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("Invalid phase event sequence");
  return value;
}
export function phaseSeqs(value: unknown): number[] {
  if (!Array.isArray(value)) throw new Error("Invalid phase event sequence list");
  const seqs = value.map(phaseSeq);
  if (new Set(seqs).size !== seqs.length) throw new Error("Duplicate phase event sequence");
  return seqs;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid phase payload object");
  return value as Record<string, unknown>;
}
function sha(value: unknown): string {
  if (typeof value !== "string" || !isOid(value)) throw new Error("Invalid phase commit SHA");
  return value;
}
export function targetKey(target: Pick<PhaseTarget, "repo" | "branch">): string {
  return JSON.stringify([target.repo, target.branch]);
}
function target(value: unknown): PhaseTarget {
  const row = object(value);
  return {
    repo: phaseIdentity(row.repo, "repo"),
    branch: phaseIdentity(row.branch, "branch"),
    base_sha: sha(row.base_sha),
  };
}
function checkpointTarget(value: unknown): CheckpointTarget {
  const p = object(value);
  const roles = phaseTexts(p.required_review_roles, "review role");
  if (new Set(roles).size !== roles.length) throw new Error("Duplicate phase review role");
  return {
    ...target(p),
    checkpoint_sha: sha(p.checkpoint_sha),
    review_seqs: phaseSeqs(p.review_seqs),
    verification_seq: phaseSeq(p.verification_seq),
    required_review_roles: roles,
  };
}
function targets<T extends PhaseTarget>(value: unknown, parse: (value: unknown) => T): T[] {
  if (!Array.isArray(value) || !value.length) throw new Error("Phase requires at least one target");
  const result = value.map(parse);
  if (new Set(result.map(targetKey)).size !== result.length) throw new Error("Duplicate phase target");
  return result;
}
function description(p: Record<string, unknown>): PhaseDescription {
  return {
    title: phaseText(p.title, "title"),
    ...(p.scope === undefined ? {} : { scope: phaseText(p.scope, "scope") }),
    exit_criteria: phaseTexts(p.exit_criteria, "exit criteria"),
    freeze_seq: p.freeze_seq === null ? null : phaseSeq(p.freeze_seq),
    targets: targets(p.targets, target),
  };
}
/** Decode phase event payloads without accepting missing or malformed witness references. */
export function decodePhaseEvent(
  event: EventRecord,
):
  | { kind: "start"; payload: PhaseStarted }
  | { kind: "checkpoint"; payload: PhaseCheckpointed }
  | { kind: "pivot"; payload: PhasePivoted } {
  const p = object(JSON.parse(event.payload_json));
  switch (event.event_type) {
    case "PHASE_STARTED":
      return { kind: "start", payload: { phase_id: phaseId(p.phase_id), ...description(p) } };
    case "PHASE_CHECKPOINTED":
      return {
        kind: "checkpoint",
        payload: {
          phase_id: phaseId(p.phase_id),
          freeze_seq: phaseSeq(p.freeze_seq),
          summary: phaseText(p.summary, "summary"),
          ...(p.next === undefined ? {} : { next: phaseText(p.next, "next") }),
          targets: targets(p.targets, checkpointTarget),
        },
      };
    case "PHASE_PIVOTED":
      if (typeof p.invalidate_checkpoints !== "boolean")
        throw new Error("Invalid phase checkpoint invalidation flag");
      return {
        kind: "pivot",
        payload: {
          ...description(p),
          from_phase_id: phaseId(p.from_phase_id),
          to_phase_id: phaseId(p.to_phase_id),
          reason: phaseText(p.reason, "reason"),
          superseded_decision_seqs: phaseSeqs(p.superseded_decision_seqs),
          invalidate_checkpoints: p.invalidate_checkpoints,
          amend_seq: p.amend_seq === null ? null : phaseSeq(p.amend_seq),
        },
      };
    default:
      throw new Error(`Unknown phase event ${event.event_type}`);
  }
}
