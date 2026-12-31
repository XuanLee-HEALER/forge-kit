import { verificationRetries } from "../../verification-contracts/verification-retries";
import {
  fullReceiptStillValid,
  incrementalEvidence,
  incrementalReceiptVerifier,
  incrementalNarrowingVerifier,
} from "../domain-queries/incremental-verification";
import { replaySpecEvents } from "../spec/spec-state";
import { join } from "node:path";
import { readChangedCommitPaths } from "../../git/changed-paths";
import { runGit } from "../../git/git";
import { sha256Hex } from "../../shared/hash";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  recordedVerificationSelection,
  type FullVerificationMeta,
} from "../../verification-contracts/verification-receipt";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import {
  resolveInstance,
  resolveVerificationInstance,
  resolveVerificationForRepo,
} from "../../workbench/instance";
import { verificationPolicy, verificationPolicyProofs } from "../../workflow/workflow-config";
import { verifyRead } from "../base/chain-check";
import type { TaskReadAccess, TaskRepoRecord } from "../base/types";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import type { CheckpointTarget, PhaseTarget } from "./phase-types";

type WitnessPhase = { id: string; base: string; start: number };
type Payload = { status: string; meta?: FullVerificationMeta };

/** Read actual tool receipts for one immutable candidate, newest first. */
function candidates(
  ledger: TaskReadAccess,
  task: string,
  attachment: TaskRepoRecord,
  head: string,
  floor: number,
) {
  return ledger.db
    .query<{ seq: number; payload_json: string }, [string, string, string, string, number]>(
      `SELECT seq,payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=? AND sha=?
      AND seq>? AND event_type='EVIDENCE_CAPTURED' AND actor='tool'
      AND json_extract(payload_json,'$.kind')='verify' AND json_extract(payload_json,'$.source')='tool' ORDER BY seq DESC`,
    )
    .all(task, attachment.repo, attachment.branch, head, floor);
}

function attachmentFloor(
  ledger: TaskReadAccess,
  task: string,
  attachment: TaskRepoRecord,
  before = Number.MAX_SAFE_INTEGER,
) {
  return (
    ledger.db
      .query<{ seq: number }, [string, string, string, number]>(
        `SELECT MAX(seq) AS seq FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=?
     AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') AND seq < ?`,
      )
      .get(task, attachment.repo, attachment.branch, before)?.seq ?? 0
  );
}

function phaseBound(meta: FullVerificationMeta, phase: WitnessPhase, seq: number) {
  return (
    meta.phase_id === phase.id &&
    meta.phase_start_seq === phase.start &&
    meta.base_sha === phase.base &&
    seq > phase.start &&
    Array.isArray(meta.requested_stages) &&
    meta.requested_stages.length > 0 &&
    new Set(meta.requested_stages).size === meta.requested_stages.length &&
    meta.requested_stages.every((id) => typeof id === "string" && !!id)
  );
}

function fullBound(meta: FullVerificationMeta) {
  return (
    (meta.verification_scope === undefined || meta.verification_scope === "full") &&
    !["phase_id", "phase_start_seq", "requested_stages"].some((key) => Object.hasOwn(meta, key))
  );
}

/** Independently re-resolve policy and stage closure for the latest relevant execution. */
function currentWitness(
  ledger: TaskReadAccess,
  task: string,
  attachment: TaskRepoRecord,
  dir: string,
  head: string,
  freeze: number,
  phase?: WitnessPhase,
  profile?: string,
) {
  const config = resolveInstance(ledger.workbenchRoot);
  const settings = resolveVerificationForRepo(config, attachment.repo, profile);
  const branchHead = runGit(dir, ["rev-parse", "refs/heads/" + attachment.branch]);
  if (branchHead.code || branchHead.stdout.trim() !== head) return;
  const { floors } = replaySpecEvents(ledger, task, Infinity);
  for (const row of candidates(
    ledger,
    task,
    attachment,
    head,
    Math.max(freeze, attachmentFloor(ledger, task, attachment), floors.test - 1, floors.lint - 1),
  )) {
    const payload = JSON.parse(row.payload_json) as Payload;
    if (payload.meta?.verification_profile !== profile) continue;
    const directed = payload.meta?.verification_scope === "phase";
    if (directed && (!phase || payload.meta?.phase_id !== phase.id || row.seq <= phase.start)) continue;
    const meta = currentVerificationMeta(payload.meta, task, freeze, true, profile);
    if (!meta) return;
    if (directed && !phaseBound(meta, phase!, row.seq)) return;
    if (!directed && !fullBound(meta)) return;
    if (meta.environment !== "isolated" && meta.environment !== settings.environment) return;
    const policy = verificationPolicy(
      ledger.workbenchRoot,
      attachment.repo,
      head,
      config,
      meta.environment,
      dir,
      profile,
    );
    const expected = verificationSelection(
      dir,
      directed ? phase!.base : attachment.base_sha,
      head,
      config,
      settings.stages,
      directed ? meta.requested_stages : undefined,
      {
        root: ledger.workbenchRoot,
        repo: attachment.repo,
        settings,
        version: meta.selection_version === 2 ? 2 : 1,
        environment: meta.environment,
      },
    ).receipt;
    if (
      payload.status !== "pass" ||
      fullVerificationStatus(payload.status, meta, settings.stages, policy, undefined, {
        conditional: true,
        retries: verificationRetries(config.stages),
        selection: expected,
        failFast: settings.fail_fast,
        alwaysStages: new Set(settings.stages.filter((id) => config.stages.get(id)?.value.always)),
        acceptsNarrowing: incrementalNarrowingVerifier(
          ledger,
          {
            task,
            repo: attachment.repo,
            branch: attachment.branch,
            base: attachment.base_sha,
            head,
            dir,
            freeze,
            floors,
            before: row.seq,
            config,
            profile,
          },
          meta,
        ),
        acceptsReuse: directed
          ? undefined
          : incrementalReceiptVerifier(
              ledger,
              {
                task,
                repo: attachment.repo,
                branch: attachment.branch,
                base: attachment.base_sha,
                head,
                dir,
                freeze,
                floors,
                before: row.seq,
                config,
                profile,
              },
              meta,
            ),
        dependencies: new Map([...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
      }) !== "pass"
    )
      return;
    const context = {
      task,
      repo: attachment.repo,
      branch: attachment.branch,
      base: attachment.base_sha,
      head,
      dir,
      freeze,
      floors,
      before: Number.MAX_SAFE_INTEGER,
      config,
      profile,
    };
    if (!fullReceiptStillValid(ledger, context, row.seq, expected.selected_stages)) return;
    return row.seq;
  }
}

/** Require current final full evidence. Any evidence or input error is non-passing. */
export function finalVerificationWitness(
  ledger: TaskReadAccess,
  task: string,
  attachment: TaskRepoRecord,
  dir: string,
  head: string,
  freezeSeq: number | null,
  profile?: string,
): number | undefined {
  if (freezeSeq === null) return;
  try {
    return currentWitness(ledger, task, attachment, dir, head, freezeSeq, undefined, profile);
  } catch {
    return;
  }
}

/** A checkpoint must reference the latest relevant passing tool receipt at live HEAD. */
export function collectPhaseVerification(
  ledger: TaskReadAccess,
  task: string,
  attachment: TaskRepoRecord,
  target: PhaseTarget,
  phaseId: string,
  head: string,
  freezeSeq: number,
  startSeq: number,
): number {
  const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
  const seq = currentWitness(ledger, task, attachment, dir, head, freezeSeq, {
    id: phaseId,
    base: target.base_sha,
    start: startSeq,
  });
  if (seq === undefined)
    throw new Error(
      "Missing current passing phase or full verification for " + attachment.repo + ":" + attachment.branch,
    );
  const config = resolveInstance(ledger.workbenchRoot);
  for (const profile of resolveVerificationForRepo(config, attachment.repo).required_profiles) {
    if (finalVerificationWitness(ledger, task, attachment, dir, head, freezeSeq, profile) === undefined)
      throw new Error(
        `Missing current full verification for profile "${profile}" at ${attachment.repo}:${attachment.branch}`,
      );
  }
  return seq;
}

/** Recheck a historical witness against its recorded selection and immutable Git manifest. */
export function validateHistoricalVerification(
  ledger: TaskReadAccess,
  task: string,
  attachment: TaskRepoRecord,
  target: CheckpointTarget,
  phaseId: string,
  freezeSeq: number,
  checkpointSeq: number,
  startSeq: number,
  verificationProjection = false,
): boolean {
  try {
    const row = candidates(
      ledger,
      task,
      attachment,
      target.checkpoint_sha,
      Math.max(freezeSeq, attachmentFloor(ledger, task, attachment, checkpointSeq)),
    ).find((entry) => {
      if (entry.seq >= checkpointSeq) return false;
      const { meta } = JSON.parse(entry.payload_json) as Payload;
      return (
        meta?.verification_profile === undefined &&
        (meta?.verification_scope !== "phase" || (meta.phase_id === phaseId && entry.seq > startSeq))
      );
    });
    if (!row || row.seq !== target.verification_seq) return false;
    const payload = JSON.parse(row.payload_json) as Payload;
    const meta = currentVerificationMeta(payload.meta, task, freezeSeq, true);
    if (
      !meta ||
      payload.status !== "pass" ||
      !/^[a-f0-9]{64}$/.test(meta.policy_sha256 ?? "") ||
      (meta.environment !== "isolated" && meta.environment !== "worktree")
    )
      return false;
    const directed = meta.verification_scope === "phase";
    if (directed && !phaseBound(meta, { id: phaseId, base: target.base_sha, start: startSeq }, row.seq))
      return false;
    if (!directed && !fullBound(meta)) return false;
    const config = verificationProjection
      ? resolveVerificationInstance(ledger.workbenchRoot)
      : resolveInstance(ledger.workbenchRoot);
    const dir = join(ledger.workbenchRoot, attachment.repo);
    const settings = resolveVerificationForRepo(config, attachment.repo);
    const floors = replaySpecEvents(ledger, task, checkpointSeq).floors;
    const context = {
      task,
      repo: attachment.repo,
      branch: attachment.branch,
      base: attachment.base_sha,
      head: target.checkpoint_sha,
      dir,
      freeze: freezeSeq,
      floors,
      before: checkpointSeq,
      config,
    };
    const policy = verificationPolicy(
      ledger.workbenchRoot,
      attachment.repo,
      target.checkpoint_sha,
      config,
      meta.environment,
      dir,
    );
    const base = directed ? target.base_sha : attachment.base_sha;
    if (policy !== meta.policy_sha256) {
      // A signed checkpoint preserves the actual executions accepted under its then-current policy.
      // The old policy cannot attest a reuse reference after configuration changes.
      const selection = recordedVerificationSelection(meta);
      if (!selection || selection.base_sha !== base || !verifyRead(ledger, task).ok) return false;
      const paths = readChangedCommitPaths(dir, base, target.checkpoint_sha);
      const digest = sha256Hex(Buffer.from(paths.length ? paths.join("\n") + "\n" : "", "utf8"));
      if (digest !== selection.changed_files_sha256) return false;
      if (
        directed &&
        (selection.skipped_stages.length ||
          !meta.requested_stages!.every((id) => selection.selected_stages.includes(id)))
      )
        return false;
      // A retry is authorized only when the independently computed closure still matches
      // the execution's original policy proof, including its configured retry bound.
      const proofs = verificationPolicyProofs(
        ledger.workbenchRoot,
        attachment.repo,
        target.checkpoint_sha,
        config,
        meta.environment,
        dir,
      ).incrementalPolicies;
      const retries = verificationRetries(config.stages);
      const historicalRetries = new Map<string, number>();
      if (Array.isArray(meta.stages)) {
        for (const result of meta.stages) {
          const bound = retries.get(result.stage);
          const proof = proofs.get(result.stage);
          if (bound !== undefined && proof !== undefined && proof === result.incremental_policy_sha256)
            historicalRetries.set(result.stage, bound);
        }
      }
      return (
        fullVerificationStatus(payload.status, meta, selection.ids, meta.policy_sha256, undefined, {
          conditional: true,
          selection,
          retries: historicalRetries,
        }) === "pass" &&
        incrementalEvidence(ledger, context).subsequentInvalidation(row.seq, selection.selected_stages) ===
          undefined
      );
    }
    const selection = verificationSelection(
      dir,
      base,
      target.checkpoint_sha,
      config,
      settings.stages,
      directed ? meta.requested_stages : undefined,
      {
        root: ledger.workbenchRoot,
        repo: attachment.repo,
        settings,
        version: meta.selection_version === 2 ? 2 : 1,
        environment: meta.environment,
      },
    ).receipt;
    return (
      fullVerificationStatus(payload.status, meta, settings.stages, policy, undefined, {
        conditional: true,
        selection,
        dependencies: new Map([...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
        retries: verificationRetries(config.stages),
        failFast: settings.fail_fast,
        alwaysStages: new Set(settings.stages.filter((id) => config.stages.get(id)?.value.always)),
        acceptsNarrowing: incrementalNarrowingVerifier(ledger, { ...context, before: row.seq }, meta),
        acceptsReuse: directed
          ? undefined
          : incrementalReceiptVerifier(ledger, { ...context, before: row.seq }, meta),
      }) === "pass" && fullReceiptStillValid(ledger, context, row.seq, selection.selected_stages)
    );
  } catch {
    return false;
  }
}
