import { checkForbiddenPaths } from "./execution/forbidden-paths";
import { parseNarrowStages } from "./execution/verification-narrowing";
import { bindVerificationStageInputs } from "./execution/instance-stage-command";
import { executionSnapshot, recheckExecution } from "../ledger/delivery-checks/execution";
import { cleanupBeforeVerify } from "../ledger/maintenance/runs-lifecycle";
import { Ledger } from "../ledger/store";
import { usesV05 } from "../ledger/base/types";
import { findWorkbenchRoot } from "../workbench/config";
import {
  missingVerificationStages,
  resolveVerificationInstance,
  resolveVerificationForRepo,
} from "../workbench/instance";
import { checkMigration } from "../assets/managed-assets";
import { installedInstance, verificationPolicy } from "../workflow/workflow-config";
import { checkVerificationCheckout, prepareVerificationCheckout } from "./isolation/verification-checkout";
import { snapshotCheckoutGitlinks } from "./isolation/verification-gitlinks";
import {
  defaultVerificationTimeout,
  verificationLogDirectory,
} from "../verification-runtime/execution/verification-log";
import { reuseVerification } from "./receipts/verification-receipt-reuse";
import { VerificationRun, type VerificationKind } from "./execution/verification-run";
import { VerificationSchedule, VerificationSchedulingError } from "./execution/verification-scheduling";
import { enterVerificationScope } from "./isolation/verification-scope";
import { createTemporaryDirectory } from "./isolation/verification-temp";
import { prepareIncrementalVerification } from "./execution/incremental-verification";
import { executeVerificationPreparation } from "./execution/verification-prepare";
import { verificationCommandPlan } from "./execution/verification-command-plan";
import { preflightVerification, VerificationInputError } from "./execution/verification-preflight";
import { verificationOutput } from "./verification-output";
import {
  FixtureArgumentError,
  fixtureEntries,
  captureVerificationFixtures,
} from "./isolation/verification-fixtures";
import { executeVerificationStages } from "./execution/verification-stages";
import {
  verificationSelection,
  writeVerificationManifest,
} from "../verification-runtime/execution/verification-selection";

import { bindPhaseVerification, fullScope } from "./execution/verification-phase";

export interface VerifyOptions {
  task?: string;
  repo?: string;
  cwd?: string;
  mode?: string;
  replace?: boolean;
  offline?: boolean;
  isolated?: boolean;
  fixtureEnv?: string[];
  kind?: string;
  stage?: string[];
  profile?: string;
  narrowStage?: string[];
  noReuse?: boolean;
}

/** Validate CLI options and run a version-bound verification, retaining evidence and releasing owned resources. */
export function verifyCli(values: VerifyOptions, forwarded: string[] | undefined) {
  const argv = forwarded ?? [];
  const kind = values.kind as VerificationKind | undefined;
  if ((values.profile !== undefined || values.narrowStage) && (kind !== undefined || forwarded !== undefined))
    throw new Error("--profile and --narrow-stage require configured verification stages");
  if (values.stage && (values.kind !== undefined || forwarded !== undefined || values.replace))
    throw new Error("--stage cannot be combined with --kind, a custom command or --replace");
  if (values.replace && values.kind !== undefined)
    throw new Error("--replace is only available for full verification");
  if (
    (values.mode !== undefined && values.mode !== "all") ||
    ((forwarded !== undefined || kind !== undefined) &&
      (!argv.length ||
        !kind ||
        !["lint", "test", "build", "hurl"].includes(kind) ||
        values.mode !== undefined))
  )
    throw new Error(
      "Use --mode all for the configured verification stages, or --kind lint|test|build|hurl -- <command> [args...] for an executable command",
    );
  const root = findWorkbenchRoot(values.cwd);
  checkMigration(root);
  const ledger = new Ledger(root);
  let run: VerificationRun | undefined;
  try {
    const snap = executionSnapshot(ledger, values, (repo, dir) => {
      // The source checkout still requires a clean tree, even when execution uses isolation.
      if (values.isolated) return;
      const config = kind ? installedInstance(root, true) : resolveVerificationInstance(root);
      const selection = config && resolveVerificationForRepo(config, repo, values.profile);
      if (selection?.environment !== "isolated") checkForbiddenPaths(dir, selection?.forbidden_paths ?? []);
    });
    const modern = usesV05(ledger, snap.task_id);
    const started = Date.now();
    if (!values.stage && values.profile === undefined)
      run = new VerificationRun(root, ledger, snap, started, kind, argv, values.fixtureEnv);
    const config = kind ? installedInstance(root, true) : resolveVerificationInstance(root);
    const selection = config && resolveVerificationForRepo(config, snap.repo, values.profile);
    const stages = selection?.stages ?? [];
    const phaseBinding =
      values.stage && config ? bindPhaseVerification(ledger, snap, config, stages, values.stage) : undefined;
    run ??= new VerificationRun(root, ledger, snap, started, kind, argv, values.fixtureEnv);
    run.profile = values.profile;
    run.phaseBinding = phaseBinding;
    if (!kind && !phaseBinding) run.fullScope = fullScope(ledger, snap);

    const actualEnvironment = values.isolated ? "isolated" : (selection?.environment ?? "worktree");
    run.environment = actualEnvironment;
    const timeoutMs = selection?.timeout_ms ?? defaultVerificationTimeout;
    run.logRetentionDays = config?.verification.value.failure_log_retention_days ?? 7;
    if (!kind && !stages.length) throw new Error(missingVerificationStages(snap.repo));
    if ((!kind || modern) && !snap.freeze_seq)
      throw new Error("Freeze the confirmed specification before verification");
    run.offline = Boolean(values.offline);
    run.phase = "verification changed paths";
    const manifest =
      !kind && config
        ? verificationSelection(
            snap.dir,
            phaseBinding?.base_sha ?? snap.base,
            snap.head,
            config,
            stages,
            phaseBinding?.requested_stages,
            { root, repo: snap.repo, settings: selection!, environment: actualEnvironment },
          )
        : undefined;
    run.selection = manifest?.receipt;
    const selectedStages = manifest?.receipt.selected_stages ?? [];
    if (config) run.narrowRequests = parseNarrowStages(values.narrowStage ?? [], config, selectedStages);
    const prepare = actualEnvironment === "isolated" ? (selection?.prepare ?? []) : [];
    run.phase = "verification static preflight";
    try {
      preflightVerification(root, snap, config, selectedStages, prepare, values.fixtureEnv);
    } catch (error) {
      // Static input diagnostics can contain paths from Git and filesystem errors.
      // Sanitize the diagnostic before abort records it and appends its readable local log path.
      if (error instanceof VerificationInputError)
        throw new VerificationInputError(
          verificationOutput({ cwd: root, repo: snap.repo }).error(error).message,
          error.relativeInputs,
        );
      throw error;
    }
    run.phase = "instance configuration";
    if (!kind && config)
      run.policyDigest = verificationPolicy(
        root,
        snap.repo,
        snap.head,
        config,
        actualEnvironment,
        snap.dir,
        run.profile,
      );
    if (run.fixtureEnv?.length) {
      run.phase = "fixture preparation";
      run.fixtureSnapshot = captureVerificationFixtures(snap.dir, root, run.fixtureEnv, ledger.db);
    }
    cleanupBeforeVerify(ledger, [...fixtureEntries(values.fixtureEnv ?? []).values()]);
    run.logDir = verificationLogDirectory(root, run.logRetentionDays, snap.task_id);
    const commonEnv = {
      FORGE_VERIFICATION_SCOPES: enterVerificationScope(root, { task: snap.task_id, head: snap.head }),
      FORGE_VERIFY_ACTIVE_SHA: snap.head,
      FORGE_VERIFY_ENVIRONMENT: actualEnvironment,
      GIT_TERMINAL_PROMPT: "0",
    };
    if (!kind && config) {
      run.schedule = new VerificationSchedule(
        ledger,
        snap,
        run.logDir,
        started,
        actualEnvironment === "isolated" ? timeoutMs : 10_000,
      );
      run.schedule.acquire(Boolean(values.replace), config.verification.value.max_concurrent);
      recheckExecution(ledger, snap);
      run.recheckPolicy();
      if (phaseBinding) {
        const current = resolveVerificationInstance(root);
        const binding = bindPhaseVerification(
          ledger,
          snap,
          current,
          resolveVerificationForRepo(current, snap.repo, run.profile).stages,
          values.stage!,
        );
        if (JSON.stringify(binding) !== JSON.stringify(phaseBinding))
          throw new Error("Active phase changed during verification");
      }
      run.schedule.checkpoint();
    }
    if (run.fixtureSnapshot) {
      run.phase = "fixture preparation";
      run.temporary ??= createTemporaryDirectory(snap.dir, root);
      run.fixtures = run.fixtureSnapshot.materialize(run.temporary);
    }
    if (!kind && config) {
      run.phase = "verification changed-file manifest";
      run.temporary ??= createTemporaryDirectory(snap.dir);
      run.stageInputs = bindVerificationStageInputs(
        manifest!.receipt,
        writeVerificationManifest(run.temporary, manifest!.bytes),
      );
    }
    const offline = run.offline;
    const checkout = prepareVerificationCheckout(
      run,
      commonEnv,
      actualEnvironment,
      timeoutMs,
      kind ? undefined : config,
      selectedStages,
    );
    run.checkForbiddenPaths = () => checkForbiddenPaths(checkout.dir, selection?.forbidden_paths ?? []);
    run.phase = "forbidden path preflight";
    run.checkForbiddenPaths();
    const { dir, checkGit, worktreeGitlinks } = checkout;
    run.phase = "checkout preflight";
    recheckExecution(ledger, snap);
    const checkoutGitlinks = worktreeGitlinks ?? snapshotCheckoutGitlinks(dir, snap.head, checkGit);
    run.recheckCheckout = () =>
      checkVerificationCheckout(run!, checkout, checkoutGitlinks, actualEnvironment);
    Object.assign(checkout.baseEnv, run.fixtures?.env);
    if (config && (!kind || prepare.length))
      run.execution = verificationCommandPlan(
        run,
        config,
        checkout,
        actualEnvironment,
        prepare,
        selectedStages,
        offline,
      );
    if (config)
      prepareIncrementalVerification(run, config, checkout, selectedStages, offline, values.noReuse);
    if (
      !phaseBinding &&
      !run.narrowRequests.size &&
      run.policyDigest &&
      config &&
      selection &&
      run.execution?.keys
    ) {
      const reused = reuseVerification(
        run,
        config,
        selection.environment,
        actualEnvironment,
        stages,
        run.policyDigest,
        checkout,
        offline,
        values.noReuse,
      );
      if (reused)
        return {
          ...reused,
          executed_count: 0,
          reused_count: 0,
          skipped_count: manifest?.receipt.skipped_stages.length ?? 0,
          ...(manifest && { skipped_stages: manifest.receipt.skipped_stages }),
        };
    }

    if (actualEnvironment === "isolated" && config && selection && prepare.length)
      executeVerificationPreparation(
        run,
        config,
        prepare,
        checkout,
        checkoutGitlinks,
        selection.prepare_timeout_ms,
        offline,
      );
    run.checkForbiddenPaths();
    executeVerificationStages(run, config, selectedStages, checkout, actualEnvironment, timeoutMs);
    checkVerificationCheckout(run, checkout, checkoutGitlinks, actualEnvironment);
    run.checkForbiddenPaths();
    const ok = run.publish(stages);
    return {
      ok,
      task_id: snap.task_id,
      head: snap.head,
      results: run.results,
      executed_count: run.results.filter((result) => !("reused" in result && result.reused)).length,
      reused_count: run.results.filter((result) => "reused" in result && result.reused).length,
      skipped_count: manifest?.receipt.skipped_stages.length ?? 0,
      ...(manifest && { skipped_stages: manifest.receipt.skipped_stages }),
      ...(run.profile !== undefined && { verification_profile: run.profile }),
      ...(run.narrowedStages.length && {
        narrowed_count: run.narrowedStages.length,
        narrowed_stages: run.narrowedStages,
      }),
      ...(run.blockedStages.length && { blocked_stages: run.blockedStages }),
    };
  } catch (error) {
    if (error instanceof VerificationSchedulingError) throw error;
    run?.schedule?.checkpoint();
    const failure = run?.canRecordAborted ? run.abort(error) : error;
    if (run?.phase === "verification static preflight" && !(error instanceof FixtureArgumentError))
      throw verificationOutput({ cwd: root, repo: run.snap.repo }).error(failure);
    throw failure;
  } finally {
    try {
      run?.dispose();
    } finally {
      ledger.closeDb();
    }
  }
}
