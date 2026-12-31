import { withSpecReadScope } from "../spec/spec-read-scope";
import { canonicalRepoPath } from "../../workbench/config";
import { installedInstance } from "../../workflow/workflow-config";
import { lifecycleSession } from "../base/session";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import { canonicalJson, type TaskReadAccess, type TaskRepoRecord } from "../base/types";
import { getActiveDecisions } from "../spec/decision-queries";
import { getSpecState } from "../spec/spec-state";
import {
  phaseId,
  phaseIdentity,
  phaseSeq,
  phaseSeqs,
  phaseText,
  phaseTexts,
  targetKey,
} from "../phase-facts/phase-payload";
import { phaseGitTarget, projectPhase } from "./phase-projection";
import type {
  CheckpointTarget,
  PhaseCheckpointed,
  PhaseDescription,
  PhasePivoted,
  PhaseProjection,
  PhaseStarted,
} from "./phase-types";
import { collectPhaseReview } from "./review-witness";
import { collectPhaseVerification } from "./verification-witness";

type TargetOptions = { repo?: string; branch?: string };
type DescriptionOptions = TargetOptions & { title?: string; scope?: string; exitCriteria?: string[] };
export type StartOptions = DescriptionOptions & { id?: string };
export type CheckpointOptions = TargetOptions & { id?: string; summary?: string; next?: string };
export type PivotOptions = DescriptionOptions & {
  to?: string;
  reason?: string;
  supersedeDecision?: string[];
  invalidateCheckpoints?: boolean;
};

function requireOpen(ledger: TaskReadAccess, taskId: string) {
  const task = ledger.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.status !== "OPEN")
    throw new Error(`Phase writes require an OPEN task: ${taskId} is ${task.status}`);
}
function selectAttachments(ledger: TaskReadAccess, taskId: string, options: TargetOptions) {
  if ((options.repo === undefined) !== (options.branch === undefined))
    throw new Error("Phase target requires --repo and --branch together");
  const attachments = ledger.getTaskRepos(taskId);
  const selected =
    options.repo === undefined
      ? attachments
      : attachments.filter(
          (row) =>
            row.repo === canonicalRepoPath(ledger.workbenchRoot, phaseIdentity(options.repo, "repo")) &&
            row.branch === phaseIdentity(options.branch, "branch"),
        );
  if (!selected.length) throw new Error("No matching attached phase targets");
  return selected;
}
function findProjection(phase: PhaseProjection | undefined, attachment: TaskRepoRecord) {
  return phase?.targets.find((target) => targetKey(target) === targetKey(attachment));
}
function description(
  ledger: TaskReadAccess,
  taskId: string,
  options: DescriptionOptions,
  phase: PhaseProjection | undefined,
  invalidate: boolean,
): PhaseDescription {
  const selected = selectAttachments(ledger, taskId, options);
  const targets = selected.map((attachment) => {
    const git = phaseGitTarget(ledger, attachment);
    const base_sha = invalidate
      ? git.base
      : (findProjection(phase, attachment)?.effective_base_sha ?? git.base);
    return { repo: attachment.repo, branch: attachment.branch, base_sha };
  });
  return {
    title: phaseText(options.title, "title"),
    ...(options.scope === undefined ? {} : { scope: phaseText(options.scope, "scope") }),
    exit_criteria: phaseTexts(options.exitCriteria ?? [], "exit criteria"),
    freeze_seq: getSpecState(ledger, taskId, { metadataOnly: true }).freeze_seq,
    targets,
  };
}
function uniqueId(phase: PhaseProjection | undefined, candidate: unknown) {
  const id = phaseId(candidate);
  if (phase?.history.some((row) => row.phase_id === id))
    throw new Error(`Phase ID already exists: ${id}; choose an unused ID in this task history`);
  return id;
}
/** Start a phase from the current attachment's validated checkpoint prefix. */
export function startPhase(ledger: TaskReadAccess, taskId: string, options: StartOptions) {
  return withImmediateTx(ledger.db, () => {
    requireOpen(ledger, taskId);
    const phase = projectPhase(ledger, taskId);
    if (phase?.current.status === "ACTIVE") throw new Error("An ACTIVE phase already exists");
    const payload: PhaseStarted = {
      phase_id: uniqueId(phase, options.id),
      ...description(ledger, taskId, options, phase, false),
    };
    appendEventInTx(ledger.db, {
      task_id: taskId,
      event_type: "PHASE_STARTED",
      actor: "agent",
      session_id: lifecycleSession(),
      payload: { ...payload },
    });
    return projectPhase(ledger, taskId)!;
  });
}
function frozenState(ledger: TaskReadAccess, taskId: string, freshDocuments = false) {
  const spec = getSpecState(ledger, taskId, { freshDocuments });
  if (spec.state !== "FROZEN" || spec.freeze_seq === null || spec.drift_detected)
    throw new Error("Phase checkpoint requires a FROZEN specification without drift");
  return { ...spec, freeze_seq: spec.freeze_seq };
}
function collectCheckpointTargets(
  ledger: TaskReadAccess,
  taskId: string,
  phase: PhaseProjection,
  selected: TaskRepoRecord[],
  freezeSeq: number,
): CheckpointTarget[] {
  return selected.map((attachment) => {
    const { head } = phaseGitTarget(ledger, attachment);
    const evidence = findProjection(phase, attachment);
    const target = phase.current.targets.find((row) => targetKey(row) === targetKey(attachment));
    if (
      !target ||
      !evidence ||
      evidence.error ||
      target.base_sha !== evidence.effective_base_sha ||
      evidence.review_floor_seq > phase.current.start_seq
    )
      throw new Error(`Phase target has no valid active baseline: ${attachment.repo}:${attachment.branch}`);
    const review = collectPhaseReview(
      ledger,
      taskId,
      attachment,
      target,
      head,
      freezeSeq,
      phase.current.start_seq,
      evidence.review_floor_seq,
    );
    const verification_seq = collectPhaseVerification(
      ledger,
      taskId,
      attachment,
      target,
      phase.current.phase_id,
      head,
      freezeSeq,
      phase.current.start_seq,
    );
    return { ...target, ...review, verification_seq, checkpoint_sha: head };
  });
}
/** Sign only a fixed live branch range with actual passing review and verification receipts. */
export function checkpointPhase(ledger: TaskReadAccess, taskId: string, options: CheckpointOptions) {
  return withImmediateTx(ledger.db, () => {
    const payload = withSpecReadScope(() => {
      requireOpen(ledger, taskId);
      const phase = projectPhase(ledger, taskId);
      if (!phase || phase.current.status !== "ACTIVE")
        throw new Error("Phase checkpoint requires an ACTIVE phase");
      if (options.id !== undefined && phaseId(options.id) !== phase.current.phase_id)
        throw new Error(
          `Phase ID does not match current ACTIVE phase: use --id ${phase.current.phase_id} or omit --id`,
        );
      const summary = phaseText(options.summary, "summary");
      const next = options.next === undefined ? undefined : phaseText(options.next, "next");
      const spec = frozenState(ledger, taskId);
      const policy = canonicalJson(installedInstance(ledger.workbenchRoot)?.review?.value ?? null);
      const selected = selectAttachments(ledger, taskId, options);
      const targets = collectCheckpointTargets(ledger, taskId, phase, selected, spec.freeze_seq);
      const current = projectPhase(ledger, taskId)!;
      const rechecked = collectCheckpointTargets(ledger, taskId, current, selected, spec.freeze_seq);
      if (
        canonicalJson(targets) !== canonicalJson(rechecked) ||
        canonicalJson(spec) !== canonicalJson(frozenState(ledger, taskId, true)) ||
        policy !== canonicalJson(installedInstance(ledger.workbenchRoot)?.review?.value ?? null)
      )
        throw new Error("Phase checkpoint inputs changed during validation");
      for (const [index, attachment] of selected.entries()) {
        if (phaseGitTarget(ledger, attachment).head !== targets[index].checkpoint_sha)
          throw new Error("Phase checkpoint HEAD changed during validation");
      }
      return {
        phase_id: phase.current.phase_id,
        freeze_seq: spec.freeze_seq,
        summary,
        ...(next === undefined ? {} : { next }),
        targets,
      } satisfies PhaseCheckpointed;
    });
    appendEventInTx(ledger.db, {
      task_id: taskId,
      event_type: "PHASE_CHECKPOINTED",
      actor: "agent",
      session_id: lifecycleSession(),
      payload: { ...payload },
    });
    const result = projectPhase(ledger, taskId)!;
    if (
      result.targets.some(
        (target) => target.chain.at(-1)?.seq === result.latest_seq && !target.chain.at(-1)?.valid,
      )
    )
      throw new Error("Phase checkpoint witness did not survive replay");
    return result;
  });
}
/** Invalidate only explicit effective decision sequences and optionally the selected checkpoint chains. */
export function pivotPhase(ledger: TaskReadAccess, taskId: string, options: PivotOptions) {
  return withImmediateTx(ledger.db, () => {
    requireOpen(ledger, taskId);
    const phase = projectPhase(ledger, taskId);
    if (!phase || !["ACTIVE", "CHECKPOINTED"].includes(phase.current.status))
      throw new Error("Phase pivot requires a current ACTIVE or CHECKPOINTED phase");
    const to = uniqueId(phase, options.to);
    const reason = phaseText(options.reason, "reason");
    const decisions = getActiveDecisions(ledger.db, taskId);
    const superseded_decision_seqs = phaseSeqs(
      (options.supersedeDecision ?? []).map((value) => {
        if (!/^[1-9]\d*$/.test(value)) throw new Error("Invalid decision sequence");
        return phaseSeq(Number(value));
      }),
    );
    const superseded = superseded_decision_seqs.map((seq) => {
      const decision = decisions.find((row) => row.seq === seq);
      if (!decision) throw new Error(`Decision #${seq} is not an active decision of ${taskId}`);
      return decision;
    });
    const invalidate_checkpoints = options.invalidateCheckpoints === true;
    const payload: PhasePivoted = {
      ...description(ledger, taskId, options, phase, invalidate_checkpoints),
      from_phase_id: phase.current.phase_id,
      to_phase_id: to,
      reason,
      superseded_decision_seqs,
      invalidate_checkpoints,
      amend_seq: getSpecState(ledger, taskId, { metadataOnly: true }).amend_seq,
    };
    const session = lifecycleSession();
    for (const decision of superseded) {
      appendEventInTx(ledger.db, {
        task_id: taskId,
        event_type: "DECISION_SUPERSEDED",
        actor: "agent",
        session_id: session,
        payload: {
          key: decision.key ?? null,
          supersedes_seq: decision.seq,
          reason,
          from_phase_id: payload.from_phase_id,
          to_phase_id: to,
          phase_invalidation_only: true,
        },
      });
    }
    appendEventInTx(ledger.db, {
      task_id: taskId,
      event_type: "PHASE_PIVOTED",
      actor: "agent",
      session_id: session,
      payload: { ...payload },
    });
    return projectPhase(ledger, taskId)!;
  });
}
