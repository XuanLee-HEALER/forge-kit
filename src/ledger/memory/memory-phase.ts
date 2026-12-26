import type { PhaseProjection } from "../phase/phase-types";
import { memoryText } from "./memory-text";

type PhaseRepoEvidence = {
  repo: string;
  branch: string;
  phase_verification?: {
    status: string | null;
    freshness: string;
    reason: string | null;
    sha: string | null;
  };
  final_full_verification?: { status: string };
};

/** Reserve the current phase, effective checkpoint, pivot and final gate before supplementary history. */
export function phaseMemoryRows(phase: PhaseProjection, repos: PhaseRepoEvidence[] = []) {
  const { current, targets, pivots } = phase;
  const essential = [
    `${current.phase_id} · ${current.status} · ${memoryText(current.title, 96)}`,
    ...targets.map((target) => {
      const latest = target.chain.findLast(({ valid }) => valid);
      const invalid = target.chain.filter(({ valid }) => !valid);
      return `${memoryText(target.repo + ":" + target.branch, 80)} · Latest valid checkpoint ${latest?.checkpoint_sha ?? "none"}${latest ? "" : " · Effective review base " + target.effective_base_sha}${invalid.length ? " · " + invalid.length + " invalidated checkpoint(s)" : ""}`;
    }),
  ];
  const pivot = pivots.at(-1);
  if (pivot)
    essential.push(
      `Pivot ${pivot.from_phase_id} → ${pivot.to_phase_id} · ${memoryText(pivot.reason, 160)} · Superseded decisions ${pivot.superseded_decision_seqs.length}${pivot.invalidate_checkpoints ? " · checkpoints invalidated" : ""}`,
    );
  for (const repo of repos) {
    const verify = repo.phase_verification;
    essential.push(
      `${memoryText(repo.repo + ":" + repo.branch, 80)} · Phase verification ${verify?.status ?? "missing"}${verify?.status ? " " + verify.freshness + (verify.sha ? "@" + verify.sha.slice(0, 8) : "") + (verify.reason ? " " + verify.reason : "") : ""} · Final full verification ${repo.final_full_verification?.status ?? "required"}`,
    );
  }
  const latest = targets[0]?.chain.findLast(({ valid }) => valid);
  const tight = [
    `${current.phase_id} · ${current.status}`,
    `Checkpoint ${latest?.checkpoint_sha ?? "none"}`,
    ...(pivot
      ? [
          `Pivot ${memoryText(pivot.reason, 96)} · Superseded decisions ${pivot.superseded_decision_seqs.length}`,
        ]
      : []),
    ...(targets.some(({ chain }) => chain.some(({ valid }) => !valid))
      ? ["Invalidated checkpoint history"]
      : []),
    ...(repos.length
      ? [
          `Final full verification ${repos.every((repo) => repo.final_full_verification?.status === "pass") ? "pass" : "required"}`,
        ]
      : []),
  ].join(" · ");
  return {
    essential,
    tight,
    rows: [
      ...essential,
      ...targets.flatMap((target) =>
        target.chain
          .filter(({ valid }) => !valid)
          .map(
            (checkpoint) =>
              `Invalid checkpoint ${checkpoint.phase_id} · ${checkpoint.checkpoint_sha} · ${memoryText(checkpoint.reason) ?? "invalidated"}`,
          ),
      ),
      ...phase.history
        .filter(({ phase_id }) => phase_id !== current.phase_id)
        .map((record) => `${record.phase_id} · ${record.status} · ${memoryText(record.title, 96)}`),
    ],
  };
}
