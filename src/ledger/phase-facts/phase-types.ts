/** Immutable target identities and evidence references stored in phase events. */
export interface PhaseTarget {
  repo: string;
  branch: string;
  base_sha: string;
}
export interface CheckpointTarget extends PhaseTarget {
  checkpoint_sha: string;
  review_seqs: number[];
  verification_seq: number;
  required_review_roles: string[];
}
export interface PhaseDescription {
  title: string;
  scope?: string;
  exit_criteria: string[];
  freeze_seq: number | null;
  targets: PhaseTarget[];
}
export interface PhaseStarted extends PhaseDescription {
  phase_id: string;
}
export interface PhaseCheckpointed {
  phase_id: string;
  freeze_seq: number;
  summary: string;
  next?: string;
  targets: CheckpointTarget[];
}
export interface PhasePivoted extends PhaseDescription {
  from_phase_id: string;
  to_phase_id: string;
  reason: string;
  superseded_decision_seqs: number[];
  invalidate_checkpoints: boolean;
  amend_seq: number | null;
}
export const phaseEventTypes = ["PHASE_STARTED", "PHASE_CHECKPOINTED", "PHASE_PIVOTED"] as const;
