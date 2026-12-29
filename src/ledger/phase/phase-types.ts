import type { CheckpointTarget, PhasePivoted, PhaseStarted, PhaseTarget } from "../phase-facts/phase-types";
export type {
  CheckpointTarget,
  PhaseCheckpointed,
  PhaseDescription,
  PhasePivoted,
  PhaseStarted,
  PhaseTarget,
} from "../phase-facts/phase-types";
export { phaseEventTypes } from "../phase-facts/phase-types";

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
