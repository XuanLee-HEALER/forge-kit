import { withSpecReadScope } from "../spec/spec-read-scope";
import { isGitAncestor, readGitBranchHead, resolveGitCommit } from "../../git/range-changes";
import { canonicalRepoPath } from "../../workbench/config";
import type { TaskReadAccess, TaskRepoRecord } from "../base/types";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { decodePhaseEvent, targetKey } from "../phase-facts/phase-payload";
import { phaseEventTypes } from "../phase-facts/phase-types";
import type {
  PhaseCheckpoint,
  PhaseProjection,
  PhaseRecord,
  PhaseTargetProjection,
  PhasePivot,
} from "./phase-types";
import { validateHistoricalReview } from "./review-witness";
import { validateHistoricalVerification } from "./verification-witness";
import { phaseEnabled } from "./phase-enabled";
export { phaseEnabled } from "./phase-enabled";

/** Resolve the original attachment baseline and exact live branch tip using local Git. */
export function phaseGitTarget(ledger: TaskReadAccess, attachment: TaskRepoRecord, historicalHead?: string) {
  const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
  const head = historicalHead
    ? resolveGitCommit(dir, historicalHead)
    : readGitBranchHead(dir, attachment.branch);
  if (!attachment.base_sha)
    throw new Error(`Missing phase task base for ${attachment.repo}:${attachment.branch}`);
  const base = resolveGitCommit(dir, attachment.base_sha);
  if (!isGitAncestor(dir, base, head))
    throw new Error(`Phase task base is not an ancestor of HEAD for ${attachment.repo}:${attachment.branch}`);
  return { dir, head, base };
}

/** Allow a projection caller to bind a target's Git reads to its own read policy. */
type PhaseTargetRead = <T>(attachment: TaskRepoRecord, read: () => T) => T;
const directPhaseTargetRead: PhaseTargetRead = (_attachment, read) => read();

type TargetState = {
  view: PhaseTargetProjection;
  attachment?: TaskRepoRecord;
  git?: ReturnType<typeof phaseGitTarget>;
  generation: number;
  floor: number;
  broken: boolean;
};

function invalidate(state: TargetState, seq: number, reason: string) {
  for (const edge of state.view.chain) {
    if (!edge.invalidated_seq) {
      edge.valid = false;
      edge.reason = reason;
      edge.invalidated_seq = seq;
    }
  }
  state.view.effective_base_sha = state.view.base_sha;
  state.floor = Math.max(state.floor, seq);
  state.view.review_floor_seq = state.floor;
  state.broken = false;
}

/** Revalidate one edge independently of later freezes or phase-aware review readiness. */
function edgeError(
  ledger: TaskReadAccess,
  taskId: string,
  state: TargetState,
  edge: PhaseCheckpoint,
  phase: PhaseRecord,
  verificationProjection: boolean,
  readTarget: PhaseTargetRead,
): string | undefined {
  if (edge.seq <= state.generation || phase.start_seq <= state.generation)
    return "Attachment generation changed";
  const attachment = state.attachment;
  if (!attachment || !state.git) return state.view.error ?? "Target is no longer attached";
  if (state.broken || edge.base_sha !== state.view.effective_base_sha) return "Disconnected checkpoint chain";
  const origin = phase.targets.find((target) => targetKey(target) === targetKey(edge));
  if (!origin || origin.base_sha !== edge.base_sha) return "Checkpoint does not match phase start";
  const { dir, head } = state.git;
  try {
    return readTarget(attachment, () => {
      if (
        resolveGitCommit(dir, edge.checkpoint_sha) !== edge.checkpoint_sha ||
        !isGitAncestor(dir, edge.base_sha, edge.checkpoint_sha) ||
        !isGitAncestor(dir, edge.checkpoint_sha, head)
      )
        return "Checkpoint is not on the live branch ancestry";
      if (
        !validateHistoricalReview(
          ledger,
          taskId,
          attachment,
          edge,
          edge.freeze_seq,
          edge.seq,
          phase.start_seq,
          state.floor,
        )
      )
        return "Invalid checkpoint review witness";
      if (
        !validateHistoricalVerification(
          ledger,
          taskId,
          attachment,
          edge,
          phase.phase_id,
          edge.freeze_seq,
          edge.seq,
          phase.start_seq,
          verificationProjection,
        )
      )
        return "Invalid checkpoint verification witness";
    });
  } catch (error) {
    return error instanceof Error ? error.message : "Cannot validate checkpoint";
  }
}

type ClosingHead = { repo: string; branch: string; head_sha: string | null };

/** Replay open phases against Git, or read the immutable projection captured at closure. */
export function projectPhase(
  ledger: TaskReadAccess,
  taskId: string,
  closingHeads: readonly ClosingHead[] = [],
  verificationProjection = false,
  readTarget = directPhaseTargetRead,
): PhaseProjection | undefined {
  return withSpecReadScope(() =>
    replayPhase(ledger, taskId, closingHeads, verificationProjection, readTarget),
  );
}

/** Resolve one target using the same phase history without inspecting other attachments' Git inputs. */
export function projectPhaseTarget(ledger: TaskReadAccess, attachment: TaskRepoRecord) {
  const key = targetKey(attachment);
  const projection = withSpecReadScope(() =>
    replayPhase(ledger, attachment.task_id, [], false, directPhaseTargetRead, key),
  );
  return projection?.targets.find((target) => targetKey(target) === key);
}

function replayPhase(
  ledger: TaskReadAccess,
  taskId: string,
  closingHeads: readonly ClosingHead[],
  verificationProjection: boolean,
  readTarget: PhaseTargetRead,
  selectedTarget?: string,
): PhaseProjection | undefined {
  if (!phaseEnabled(ledger, taskId)) return;
  const events = ledger.getTaskEvents(taskId);
  const closed = ledger.getTask(taskId)?.status === "CLOSED";
  if (closed) {
    const close = events.findLast((event) => event.event_type === "TASK_CLOSED");
    const snapshot =
      close && (JSON.parse(close.payload_json) as { phase_snapshot?: PhaseProjection }).phase_snapshot;
    if (snapshot) return snapshot;
  }
  const generations = new Map<string, number>();
  for (const event of events) {
    if (
      (event.event_type === "REPO_ATTACHED" || event.event_type === "REPO_DETACHED") &&
      event.repo &&
      event.branch
    ) {
      generations.set(
        targetKey({ repo: canonicalRepoPath(ledger.workbenchRoot, event.repo), branch: event.branch }),
        event.seq,
      );
    }
  }
  const states = new Map<string, TargetState>();
  for (const attachment of ledger.getTaskRepos(taskId)) {
    const key = targetKey(attachment);
    if (selectedTarget !== undefined && key !== selectedTarget) continue;
    const generation = generations.get(key) ?? 0;
    const base = attachment.base_sha ?? "";
    const view: PhaseTargetProjection = {
      repo: attachment.repo,
      branch: attachment.branch,
      base_sha: base,
      effective_base_sha: base,
      chain: [],
      review_floor_seq: generation,
    };
    const state: TargetState = { view, attachment, generation, floor: generation, broken: false };
    try {
      if (closed) throw new Error("Checkpoint validity was not captured at closure");
      const historicalHead = closingHeads.find((row) => targetKey(row) === key)?.head_sha;
      state.git = readTarget(attachment, () =>
        phaseGitTarget(ledger, attachment, historicalHead ?? undefined),
      );
      view.base_sha = state.git.base;
      view.effective_base_sha = state.git.base;
    } catch (error) {
      view.error = error instanceof Error ? error.message : "Cannot resolve phase target";
    }
    states.set(key, state);
  }
  const history: PhaseRecord[] = [];
  const pivots: PhasePivot[] = [];
  let current: PhaseRecord | undefined;
  let latest_seq = 0;
  for (const event of events) {
    if (!phaseEventTypes.some((type) => type === event.event_type)) continue;
    const decoded = decodePhaseEvent(event);
    latest_seq = event.seq;
    if (decoded.kind === "start") {
      const p = decoded.payload;
      if (current?.status === "ACTIVE" || history.some((phase) => phase.phase_id === p.phase_id))
        throw new Error("Invalid phase start history");
      current = { ...p, start_seq: event.seq, status: "ACTIVE" };
      history.push(current);
    } else if (decoded.kind === "pivot") {
      const p = decoded.payload;
      if (
        !current ||
        current.phase_id !== p.from_phase_id ||
        current.status === "PIVOTED" ||
        history.some((phase) => phase.phase_id === p.to_phase_id)
      )
        throw new Error("Invalid phase pivot history");
      current.status = "PIVOTED";
      pivots.push({ ...p, seq: event.seq });
      if (p.invalidate_checkpoints)
        for (const target of p.targets) {
          const state = states.get(targetKey(target));
          if (state) invalidate(state, event.seq, p.reason);
        }
      current = {
        phase_id: p.to_phase_id,
        title: p.title,
        ...(p.scope === undefined ? {} : { scope: p.scope }),
        exit_criteria: p.exit_criteria,
        freeze_seq: p.freeze_seq,
        targets: p.targets,
        start_seq: event.seq,
        status: "ACTIVE",
      };
      history.push(current);
    } else {
      const p = decoded.payload;
      if (!current || current.status !== "ACTIVE" || current.phase_id !== p.phase_id)
        throw new Error("Invalid phase checkpoint history");
      current.status = "CHECKPOINTED";
      current.checkpoint_seq = event.seq;
      current.summary = p.summary;
      if (p.next !== undefined) current.next = p.next;
      for (const target of p.targets) {
        const key = targetKey(target);
        if (selectedTarget !== undefined && key !== selectedTarget) continue;
        let state = states.get(key);
        if (!state) {
          state = {
            view: {
              repo: target.repo,
              branch: target.branch,
              base_sha: target.base_sha,
              effective_base_sha: target.base_sha,
              chain: [],
              review_floor_seq: generations.get(key) ?? 0,
              error: "Target is no longer attached",
            },
            generation: generations.get(key) ?? 0,
            floor: generations.get(key) ?? 0,
            broken: false,
          };
          states.set(key, state);
        }
        const edge: PhaseCheckpoint = {
          ...target,
          phase_id: p.phase_id,
          seq: event.seq,
          freeze_seq: p.freeze_seq,
          valid: false,
        };
        const reason = edgeError(ledger, taskId, state, edge, current, verificationProjection, readTarget);
        if (reason) {
          edge.reason = reason;
          if (edge.seq > state.generation) {
            state.broken = true;
            state.floor = Math.max(state.floor, edge.seq);
            state.view.review_floor_seq = state.floor;
          }
        } else {
          edge.valid = true;
          state.view.effective_base_sha = edge.checkpoint_sha;
        }
        state.view.chain.push(edge);
      }
    }
  }
  if (!current) throw new Error("Invalid phase history");
  return { current, history, pivots, targets: [...states.values()].map((state) => state.view), latest_seq };
}

/** Capture the accepted historical projection in TASK_CLOSED, before changing the task status. */
export function phaseCloseSnapshot(ledger: TaskReadAccess, taskId: string, heads: readonly ClosingHead[]) {
  const phase = projectPhase(ledger, taskId, heads);
  return phase ? { phase_snapshot: phase } : {};
}

/** The effective review base of this attachment, based only on the validated prefix. */
export function phaseReviewBase(
  ledger: TaskReadAccess,
  taskId: string,
  attachment: TaskRepoRecord,
): string | undefined {
  const target = projectPhase(ledger, taskId)?.targets.find(
    (row) => targetKey(row) === targetKey(attachment),
  );
  if (target?.error) throw new Error(target.error);
  return target?.effective_base_sha;
}

/** Resolve one currently active target, rejecting an obsolete start or truncated prefix. */
export function activePhaseTarget(
  ledger: TaskReadAccess,
  taskId: string,
  attachment: TaskRepoRecord,
  verificationProjection = false,
) {
  const phase = projectPhase(ledger, taskId, [], verificationProjection);
  if (!phase || phase.current.status !== "ACTIVE") return;
  const origin = phase.current.targets.find((target) => targetKey(target) === targetKey(attachment));
  const target = phase.targets.find((row) => targetKey(row) === targetKey(attachment));
  if (
    !origin ||
    !target ||
    target.error ||
    target.review_floor_seq > phase.current.start_seq ||
    origin.base_sha !== target.effective_base_sha
  )
    return;
  return {
    phase_id: phase.current.phase_id,
    base_sha: origin.base_sha,
    start_seq: phase.current.start_seq,
    review_floor_seq: target.review_floor_seq,
  };
}
