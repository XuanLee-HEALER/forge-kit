import type { TaskReadAccess } from "../../ledger/base/types";
import type { executionSnapshot } from "../../ledger/delivery-checks/execution";
import { activePhaseTarget } from "../../ledger/phase/phase-projection";
import { phaseEnabled } from "../../ledger/phase/phase-enabled";
import { runGit } from "../../git/git";
import { phaseStageClosure } from "../../verification-contracts/stage-selection";
import type { resolveInstance } from "../../workbench/instance";

type Snapshot = ReturnType<typeof executionSnapshot>;

export interface PhaseVerificationBinding {
  verification_scope: "phase";
  phase_id: string;
  phase_start_seq: number;
  requested_stages: string[];
  base_sha: string;
}

/** Bind explicitly requested stages to the active attachment and live branch. */
export function bindPhaseVerification(
  ledger: TaskReadAccess,
  snap: Snapshot,
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
  requested: string[],
): PhaseVerificationBinding {
  const attachment = ledger
    .getTaskRepos(snap.task_id)
    .find((row) => row.repo === snap.repo && row.branch === snap.branch);
  const target = attachment && activePhaseTarget(ledger, snap.task_id, attachment, true);
  if (!target) throw new Error("--stage requires an ACTIVE phase for this attachment");
  const ref = runGit(snap.dir, ["rev-parse", "refs/heads/" + snap.branch]);
  if (ref.code || ref.stdout.trim() !== snap.head)
    throw new Error("Phase verification requires the live branch HEAD");
  phaseStageClosure(config, stages, requested);
  return {
    verification_scope: "phase",
    phase_id: target.phase_id,
    phase_start_seq: target.start_seq,
    base_sha: target.base_sha,
    requested_stages: [...new Set(requested)],
  };
}

/** Check for phase enablement without introducing additional receipt fields in ordinary tasks. */
export function fullScope(ledger: TaskReadAccess, snap: Snapshot) {
  return phaseEnabled(ledger, snap.task_id) ? { verification_scope: "full" as const } : undefined;
}
