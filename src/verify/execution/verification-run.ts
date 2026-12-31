import { ChangedPathsBaseError } from "../../git/changed-paths";
import { IsolatedVerificationBaseError } from "../isolation/verification-gitlinks";
import { lifecycleSession } from "../../ledger/base/session";
import { rmSync } from "node:fs";
import { listWaivers, targetedTestReceipt, waiverReferenceValid } from "../../ledger/review/baseline-waivers";
import { recordEvidence } from "../../ledger/evidence/evidence";
import { recheckExecution, type executionSnapshot } from "../../ledger/delivery-checks/execution";
import type { NonInheritedDiagnostic } from "../../verification-contracts/receipt-types";
import type { Ledger } from "../../ledger/store";
import { withImmediateTx } from "../../ledger/base/transactions";
import { redactArguments, redactSecrets } from "../../shared/redact";
import { resolveVerificationInstance, type VerificationEnvironment } from "../../workbench/instance";
import { recheckVerificationManifest, type VerificationStageInputs } from "./instance-stage-command";
import { verificationRetries } from "../../verification-contracts/verification-retries";
import type { VerificationSelection } from "../../verification-contracts/stage-selection";
import { verificationPolicy } from "../../workflow/workflow-config";
import type { captureVerificationFixtures } from "../isolation/verification-fixtures";
import {
  VerificationLog,
  verificationLogDirectory,
} from "../../verification-runtime/execution/verification-log";
import {
  fullVerificationStatus,
  type BlockedStage,
  type NarrowedStage,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import { type VerificationSchedule, VerificationSchedulingError } from "./verification-scheduling";

import { bindPhaseVerification, type PhaseVerificationBinding } from "./verification-phase";
import { resolveVerificationForRepo } from "../../workbench/instance";
import {
  incrementalReceiptVerifier,
  incrementalNarrowingVerifier,
} from "../../ledger/domain-queries/incremental-verification";
import type { verificationCommandPlan } from "./verification-command-plan";

export type VerificationKind = "lint" | "test" | "build" | "hurl";

export type StageResult = VerificationStageResult & {
  output_excerpt?: string;
  kind?: VerificationKind | "verify";
  action?: string;
  options_sha256?: string;
  command?: string[];
};

/** Own the run’s journal, temporary directory, lease and publication metadata. */
export class VerificationRun {
  readonly results: StageResult[] = [];
  readonly incrementalProofs = new Map<
    string,
    Pick<VerificationStageResult, "incremental_policy_sha256" | "incremental_execution_sha256">
  >();
  readonly incrementalDiagnostics = new Map<string, NonInheritedDiagnostic>();
  readonly incrementalCandidates = new Map<string, VerificationStageResult>();
  profile?: string;
  narrowRequests = new Map<string, string>();
  readonly narrowedStages: NarrowedStage[] = [];
  checkForbiddenPaths?: () => void;
  offline = false;
  readonly blockedStages: BlockedStage[] = [];
  private readonly logs = new Map<string, VerificationLog>();
  phase = "instance configuration";
  targetedStageStarted?: number;
  canRecordAborted = true;
  environment?: VerificationEnvironment;
  fixtureSnapshot?: ReturnType<typeof captureVerificationFixtures>;
  fixtures?: ReturnType<ReturnType<typeof captureVerificationFixtures>["materialize"]>;
  policyDigest?: string;
  reuseKey?: string;
  selection?: VerificationSelection;
  phaseBinding?: PhaseVerificationBinding;
  fullScope?: { verification_scope: "full" };
  stageInputs?: VerificationStageInputs;
  recheckCheckout?: () => void;
  recheckReuseKey?: () => void;
  recheckIncrementalInputs?: () => void;
  execution?: ReturnType<typeof verificationCommandPlan>;
  logDir?: string;
  logRetentionDays = 7;
  temporary?: string;
  schedule?: VerificationSchedule;

  /**
   * Bind the run to an execution snapshot and start time. Logs, temporary files and the lease
   * are acquired only as the run progresses.
   */
  constructor(
    readonly root: string,
    readonly ledger: Ledger,
    readonly snap: ReturnType<typeof executionSnapshot>,
    readonly started: number,
    readonly kind: VerificationKind | undefined,
    readonly argv: string[],
    readonly fixtureEnv?: string[],
  ) {}

  /** Create a phase journal lazily, using the acquired lease when one is active. */
  log(key: string) {
    let journal = this.logs.get(key);
    if (!journal) {
      journal = new VerificationLog(
        (this.logDir ??= verificationLogDirectory(this.root, this.logRetentionDays, this.snap.task_id)),
        this.schedule?.lease,
      );
      this.logs.set(key, journal);
    }
    return journal;
  }

  /** Release the active journal only after the log metadata has been finalized. */
  finishLog(
    key: string,
    failed: boolean,
    keepSuccess = false,
    evidence?: Parameters<VerificationLog["finish"]>[2],
  ) {
    const meta = this.log(key).finish(failed, keepSuccess, evidence);
    this.logs.delete(key);
    return meta;
  }

  /** Re-read the locked policy before accepting or publishing evidence for configured stages. */
  recheckPolicy() {
    const { root, snap, policyDigest, environment } = this;
    if (
      policyDigest &&
      verificationPolicy(
        root,
        snap.repo,
        snap.head,
        resolveVerificationInstance(root),
        environment!,
        snap.dir,
        this.profile,
      ) !== policyDigest
    )
      throw new Error("Configured verification inputs changed during this run");
  }

  /** Preserve a reached narrowing as a separate fact, with its independently bound source if available. */
  recordNarrowing(id: string, reason: string) {
    const candidate = this.incrementalCandidates.get(id);
    const proof = this.incrementalProofs.get(id);
    this.narrowedStages.push({
      id,
      reason,
      duration_ms: 0,
      ...(candidate?.reused_from_seq !== undefined &&
        candidate.reused_from_sha &&
        proof && {
          prior_pass_seq: candidate.reused_from_seq,
          prior_pass_sha: candidate.reused_from_sha,
          ...proof,
        }),
    });
  }

  private planMetadata() {
    return {
      selection_version: 2 as const,
      ...(this.profile !== undefined && { verification_profile: this.profile }),
      ...(this.narrowedStages.length > 0 && { narrowed_stages: this.narrowedStages }),
    };
  }

  /** Revalidate the canonical selection against the private manifest before publication. */
  recheckManifest() {
    if (this.stageInputs) recheckVerificationManifest(this.stageInputs, this.selection);
  }

  /** Dispose journals, fixture snapshots, temporary checkout and lease even when an earlier release throws. */
  dispose() {
    try {
      for (const journal of this.logs.values()) journal.dispose();
    } finally {
      try {
        this.fixtureSnapshot?.dispose();
      } finally {
        try {
          if (this.temporary) rmSync(this.temporary, { recursive: true, force: true });
        } finally {
          this.schedule?.dispose();
        }
      }
    }
  }

  /** Include fixture evidence only when fixture preparation completed. */
  private fixtureMetadata() {
    return this.fixtureSnapshot ? { fixture_sha256: this.fixtureSnapshot.digests } : {};
  }

  /** Record a configured verification receipt, including any stage results collected before abort. */
  private recordRun(passed: boolean, failure?: ReturnType<VerificationLog["finish"]>) {
    const { ledger, snap, started, phase, reuseKey, environment, policyDigest, results } = this;
    recordEvidence(
      ledger,
      {
        task_id: snap.task_id,
        repo: snap.repo,
        branch: snap.branch,
        sha: snap.head,
        kind: "verify",
        source: "tool",
        actor: "tool",
        session_id: lifecycleSession(),
        status: passed ? "pass" : "fail",
        summary: failure ? "Verification failed during " + phase : "Configured verification stages",
        meta: {
          mode: "all",
          offline: this.offline,
          ...(reuseKey && { reuse_key: reuseKey }),
          ...this.fixtureMetadata(),
          ...this.selection,
          ...this.planMetadata(),
          ...this.fullScope,
          ...this.phaseBinding,
          ...(environment && { environment }),
          ...(policyDigest && { policy_sha256: policyDigest }),
          stages: results,
          ...(this.blockedStages.length && { blocked_stages: this.blockedStages }),
          review_task_id: snap.task_id,
          freeze_seq: snap.freeze_seq,
          started_at: new Date(started).toISOString(),
          duration_ms: Date.now() - started,
          ...(failure && { ...failure, startup_failure: true, failed_phase: phase }),
        },
      },
      passed && this.profile === undefined && !this.phaseBinding
        ? { kind: "verify", freezeSeq: snap.freeze_seq }
        : undefined,
    );
  }

  /** Save evidence and complete an acquired lease in the same immediate transaction. */
  private saveReceipt(write: () => void) {
    const { schedule: current, ledger, results } = this;
    try {
      if (!current) withImmediateTx(ledger.db, write);
      else
        withImmediateTx(ledger.db, () => {
          current.checkpoint();
          write();
          current.complete();
        });
    } catch (error) {
      if (error instanceof VerificationSchedulingError) throw error;
      const cause = redactSecrets(error instanceof Error ? error.message : String(error));
      const paths: string[] = [];
      for (const result of results) {
        if (result.log_path)
          paths.push(
            result.stage +
              " (exit " +
              result.exit_code +
              "): " +
              result.output_excerpt +
              "\n" +
              result.log_path,
          );
      }
      paths.push("Cannot save verification receipt: " + cause);
      throw new Error(paths.join("\n"));
    }
  }

  /** Finalize the failed phase and record an abort only for a frozen attempt. */
  abort(error: unknown) {
    const { phase, logs, kind, argv, results, snap, ledger, started } = this;
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    const key = logs.has(phase) ? phase : ([...logs.keys()].at(-1) ?? phase);
    const baseFailure =
      phase === "checkout preparation" &&
      (error instanceof ChangedPathsBaseError || error instanceof IsolatedVerificationBaseError);
    // Keep the phase in the independent log while the CLI retains its existing phase prefix.
    const phaseNote = baseFailure ? "\nFailed phase: " + phase : "";
    this.log(key).note(message + phaseNote);
    const failure = this.finishLog(key, true);
    const command = kind ? redactArguments(argv) : ["forge", "verify"];
    const executed = kind && results.find((result) => result.kind === kind);
    const stageDuration =
      this.targetedStageStarted === undefined ? 0 : Math.round(performance.now() - this.targetedStageStarted);
    if (kind)
      results.push({ kind, stage: phase, command, exit_code: 1, ...failure, duration_ms: stageDuration });
    if (snap.freeze_seq)
      this.saveReceipt(() => {
        recheckExecution(ledger, snap);
        if (!kind) this.recordRun(false, failure);
        else
          ledger.recordEvidence({
            task_id: snap.task_id,
            repo: snap.repo,
            branch: snap.branch,
            sha: snap.head,
            kind,
            source: "tool",
            actor: "tool",
            session_id: lifecycleSession(),
            status: "fail",
            summary: "Verification failed during " + phase,
            meta: {
              ...failure,
              command,
              stage: phase,
              exit_code: executed ? executed.exit_code : 1,
              ...(executed && { executed }),
              freeze_seq: snap.freeze_seq,
              review_task_id: snap.task_id,
              mode: "targeted",
              ...(executed ? { failed_phase: phase } : { startup_failure: true }),
              started_at: new Date(started).toISOString(),
              duration_ms: Date.now() - started,
              stage_duration_ms: executed?.duration_ms ?? stageDuration,
            },
          });
      });
    const excerpt =
      phaseNote && failure.output_excerpt?.endsWith(phaseNote)
        ? failure.output_excerpt.slice(0, -phaseNote.length)
        : failure.output_excerpt;
    return Error(phase + " (exit 1): " + excerpt + "\n" + failure.log_path, { cause: error });
  }

  /** Recheck the snapshot, revalidate waivers and publish the final configured or targeted receipt. */
  publish(stages: string[]) {
    const { kind, results, ledger, snap, started, environment, policyDigest } = this;
    let ok = kind ? results[0].exit_code === 0 && !results[0].termination : false;
    this.saveReceipt(() => {
      recheckExecution(ledger, snap);
      this.recheckPolicy();
      this.recheckManifest();
      this.fixtures?.verify();
      this.recheckCheckout?.();
      this.checkForbiddenPaths?.();
      this.recheckReuseKey?.();
      this.recheckIncrementalInputs?.();
      if (this.phaseBinding) {
        const config = resolveVerificationInstance(this.root);
        const binding = bindPhaseVerification(
          ledger,
          snap,
          config,
          resolveVerificationForRepo(config, snap.repo, this.profile).stages,
          this.phaseBinding.requested_stages,
        );
        if (JSON.stringify(binding) !== JSON.stringify(this.phaseBinding))
          throw new Error("Active phase changed during verification");
      }
      if (!kind) {
        const waivers = results.some((result) => result.waiver_id)
          ? listWaivers(ledger, { task: snap.task_id })
          : [];
        const targeted = waivers.length ? targetedTestReceipt(ledger, snap, snap.floors.test) : undefined;
        // Preserve each waiver's independent targeted witness even when a different stage failed.
        for (const result of results) {
          if (!result.waiver_id) continue;
          if (
            targeted !== undefined &&
            waiverReferenceValid(waivers, snap, result, Infinity, {
              policy_sha256: policyDigest,
              environment,
            })
          )
            result.targeted_seq = targeted;
          else delete result.targeted_seq;
        }
        const config = resolveVerificationInstance(this.root);
        const context = {
          task: snap.task_id,
          repo: snap.repo,
          branch: snap.branch,
          base: snap.base,
          head: snap.head,
          dir: snap.dir,
          freeze: snap.freeze_seq,
          floors: snap.floors,
          before: Infinity,
          config,
          profile: this.profile,
        };
        const meta = {
          ...this.selection,
          ...this.planMetadata(),
          ...this.fullScope,
          ...this.phaseBinding,
          environment,
          policy_sha256: policyDigest,
          offline: this.offline,
          fixture_sha256: this.fixtures?.digests,
        };
        const acceptsReuse = incrementalReceiptVerifier(ledger, context, meta);
        const acceptsNarrowing = incrementalNarrowingVerifier(ledger, context, meta);
        for (const entry of this.narrowedStages) {
          if (entry.prior_pass_seq !== undefined && !acceptsNarrowing(entry))
            throw new Error("Narrowed verification evidence is no longer valid for stage " + entry.id);
        }
        for (const result of results) {
          if (result.reused && !acceptsReuse(result))
            throw new Error("Inherited verification evidence is no longer valid for stage " + result.stage);
        }
        ok =
          fullVerificationStatus(
            "pass",
            {
              ...this.selection,
              ...this.planMetadata(),
              ...this.fullScope,
              ...this.phaseBinding,
              stages: results,
              blocked_stages: this.blockedStages,
              offline: this.offline,
              policy_sha256: policyDigest,
              environment,
            },
            stages,
            policyDigest,
            (result) => this.profile === undefined && !this.phaseBinding && result.targeted_seq !== undefined,
            {
              conditional: true,
              retries: verificationRetries(config.stages),
              selection: this.selection,
              acceptsReuse,
              acceptsNarrowing,
              alwaysStages: new Set(stages.filter((id) => config.stages.get(id)?.value.always)),
              failFast: resolveVerificationForRepo(config, snap.repo, this.profile).fail_fast,
              dependencies: new Map(
                [...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []]),
              ),
            },
          ) === "pass";
        // A missing parser binding prevents incremental proof creation. Report the binding
        // error when the selected commands otherwise succeeded, while preserving real failures.
        const commandsPassed =
          results.length + this.narrowedStages.length === this.selection?.selected_stages.length &&
          this.blockedStages.length === 0 &&
          results.every((result) => !result.termination && result.exit_code === 0);
        this.execution?.recheck(!this.execution?.keys && !commandsPassed);
        this.canRecordAborted = false;
        this.recordRun(ok);
      } else {
        this.execution?.recheck();
        this.canRecordAborted = false;
        const [{ kind: _kind, ...meta }] = results;
        ledger.recordEvidence({
          task_id: snap.task_id,
          repo: snap.repo,
          branch: snap.branch,
          sha: snap.head,
          kind,
          source: "tool",
          actor: "tool",
          session_id: lifecycleSession(),
          status: ok ? "pass" : "fail",
          summary: kind + " verification",
          meta: {
            ...meta,
            ...this.fixtureMetadata(),
            duration_ms: Date.now() - started,
            stage_duration_ms: meta.duration_ms,
            started_at: new Date(started).toISOString(),
            mode: "targeted",
            freeze_seq: snap.freeze_seq,
            review_task_id: snap.task_id,
            review_floor_seq: snap.floors.review,
          },
        });
      }
    });
    return ok;
  }
}
