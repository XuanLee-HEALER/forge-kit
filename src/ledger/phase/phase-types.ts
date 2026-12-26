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
export interface PhaseRecord extends PhaseStarted {
  start_seq: number;
  status: "ACTIVE" | "CHECKPOINTED" | "PIVOTED";
  checkpoint_seq?: number;
  summary?: string;
  next?: string;
}
export interface PhaseCheckpoint extends CheckpointTarget {
  phase_id: string;
  seq: number;
  freeze_seq: number;
  valid: boolean;
  reason?: string;
  invalidated_seq?: number;
}
export interface PhaseTargetProjection extends PhaseTarget {
  effective_base_sha: string;
  chain: PhaseCheckpoint[];
  review_floor_seq: number;
  error?: string;
}
export interface PhasePivot extends PhasePivoted {
  seq: number;
}
export interface PhaseProjection {
  current: PhaseRecord;
  history: PhaseRecord[];
  targets: PhaseTargetProjection[];
  pivots: PhasePivot[];
  latest_seq: number;
}
export const phaseEventTypes = ["PHASE_STARTED", "PHASE_CHECKPOINTED", "PHASE_PIVOTED"] as const;
