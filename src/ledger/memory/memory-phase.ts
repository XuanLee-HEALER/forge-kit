import type { PhaseProjection } from "../phase/phase-types";
import { memoryText, trimUtf8 } from "./memory-text";

type PhaseRepoEvidence = {
  repo: string;
  branch: string;
  phase_verification?: {
    status: string | null;
    freshness: string;
    reason: string | null;
    sha: string | null;
  };
  final_full_verification?: { status: string; missing_profile?: string };
};

/** Reserve the current phase, effective checkpoint, pivot and final gate before supplementary history. */
export function phaseMemoryRows(phase: PhaseProjection, repos: PhaseRepoEvidence[] = []) {
  const { current, targets, pivots } = phase;
  const pivot = pivots.at(-1);
  const essential = [
    `${current.phase_id} · ${current.status} · ${memoryText(current.title, 96)}`,
    ...(pivot
      ? [
          `Pivot ${pivot.from_phase_id} → ${pivot.to_phase_id} · ${memoryText(pivot.reason, 160)} · Superseded decisions ${pivot.superseded_decision_seqs.length}${pivot.invalidate_checkpoints ? " · checkpoints invalidated" : ""}`,
        ]
      : []),
    ...targets.map((target) => {
      const latest = target.chain.findLast(({ valid }) => valid);
      const invalid = target.chain.filter(({ valid }) => !valid);
      return `${memoryText(target.repo + ":" + target.branch, 80)} · Latest valid checkpoint ${latest?.checkpoint_sha ?? "none"}${latest ? "" : " · Effective review base " + target.effective_base_sha}${invalid.length ? " · " + invalid.length + " invalidated checkpoint(s)" : ""}`;
    }),
  ];
  for (const repo of repos) {
    const verify = repo.phase_verification;
    essential.push(
      `${memoryText(repo.repo + ":" + repo.branch, 80)} · Phase verification ${verify?.status ?? "missing"}${verify?.status ? " " + verify.freshness + (verify.sha ? "@" + verify.sha.slice(0, 8) : "") + (verify.reason ? " " + verify.reason : "") : ""} · Final full verification ${repo.final_full_verification?.status ?? "required"}${repo.final_full_verification?.missing_profile ? " · profile " + repo.final_full_verification.missing_profile : ""}`,
    );
  }
  const checkpoints = targets.flatMap((target) => {
    const latest = target.chain.findLast(({ valid }) => valid);
    return latest
      ? [`Checkpoint ${memoryText(target.repo + ":" + target.branch, 48)} ${latest.checkpoint_sha}`]
      : [];
  });
  const phaseVerification = [
    ...new Set(
      repos.map(({ phase_verification: verify }) => {
        if (!verify?.status) return "missing";
        return `${verify.status} ${verify.freshness}${verify.freshness === "stale" && verify.reason ? " " + verify.reason : ""}`;
      }),
    ),
  ];
  const missingProfiles = [
    ...new Set(
      repos.flatMap(({ final_full_verification: final }) =>
        final?.missing_profile ? [final.missing_profile] : [],
      ),
    ),
  ];
  const tight = (budget: number) => {
    const identity = `${current.phase_id} · ${current.status}`;
    const pivotSummary = (reasonBytes: number) =>
      pivot
        ? `Pivot ${memoryText(pivot.reason, reasonBytes)} · Superseded decisions ${pivot.superseded_decision_seqs.length}`
        : "";
    const followup = [
      ...(repos.length
        ? [
            `Phase verification ${phaseVerification.join(", ")}`,
            `Final full verification ${repos.every((repo) => repo.final_full_verification?.status === "pass") ? "pass" : "required"}`,
            ...(missingProfiles.length ? ["Profile required " + missingProfiles.join(", ")] : []),
          ]
        : []),
      ...(targets.some(({ chain }) => chain.some(({ valid }) => !valid))
        ? ["Invalidated checkpoint history"]
        : []),
    ];
    const render = (count: number, details: string[], pivotText: string) =>
      [
        identity,
        ...(pivotText ? [pivotText] : []),
        ...(checkpoints.length ? checkpoints.slice(0, count) : ["Checkpoint none"]),
        ...(count < checkpoints.length ? [`${checkpoints.length - count} checkpoint target(s) omitted`] : []),
        ...details,
      ].join(" · ");
    let count = Math.min(checkpoints.length, 1);
    const details: string[] = [];
    let pivotText = pivotSummary(48);
    // Keep a useful reason and the exact decision count before adding optional verification details.
    if (pivot && Buffer.byteLength(render(count, details, pivotText)) > budget) {
      pivotText = pivotSummary(16);
      if (Buffer.byteLength(render(count, details, pivotText)) > budget) count = 0;
    }
    for (const detail of followup) {
      if (Buffer.byteLength(render(count, [...details, detail], pivotText)) <= budget) details.push(detail);
    }
    if (pivot && Buffer.byteLength(render(count, details, pivotSummary(96))) <= budget)
      pivotText = pivotSummary(96);
    while (count < checkpoints.length && Buffer.byteLength(render(count + 1, details, pivotText)) <= budget)
      count++;
    return trimUtf8(render(count, details, pivotText), budget);
  };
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
