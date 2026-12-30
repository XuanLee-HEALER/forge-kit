import { runInstanceStage } from "./instance-stage-runner";
import { effectiveStageTimeout } from "../../workbench/instance-verification";
import { listWaivers, targetedTestReceipt, waiverForStage } from "../../ledger/review/baseline-waivers";
import { sha256Hex } from "../../shared/hash";
import { redactArguments, redactSecrets } from "../../shared/redact";
import {
  resolveVerificationForRepo,
  type VerificationEnvironment,
  type resolveInstance,
} from "../../workbench/instance";
import { parserInputBytes } from "../../verification-runtime/failure-parser/failure-parser";
import type { VerificationCheckout } from "../isolation/verification-checkout";
import type { StageResult, VerificationRun } from "./verification-run";
import { executableFor } from "./verification-runner";

/** Execute the targeted command or configured stages in order, honoring dependencies and failure policy. */
export function executeVerificationStages(
  run: VerificationRun,
  config: ReturnType<typeof resolveInstance> | undefined,
  stages: string[],
  { dir, baseEnv }: VerificationCheckout,
  environment: VerificationEnvironment,
  timeoutMs: number,
) {
  const { kind, argv, root, results, ledger, snap, schedule, policyDigest, execution } = run;
  if (kind) {
    run.phase = kind;
    const stageStarted = performance.now();
    run.targetedStageStarted = stageStarted;
    const executable = executableFor(argv, dir, root, baseEnv);
    if (!executable) throw new Error("Expected an executable verification runner for " + kind);
    const child = run.log(run.phase).run([executable, ...argv.slice(1)], dir, baseEnv, timeoutMs);
    results.push({
      kind,
      stage: run.phase,
      command: redactArguments(argv),
      exit_code: child.code,
      termination: child.termination,
      ...run.finishLog(run.phase, child.code !== 0 || !!child.termination, true),
      duration_ms: Math.round(performance.now() - stageStarted),
    });
    return;
  }
  if (config) {
    const settings = resolveVerificationForRepo(config, snap.repo, run.profile);
    const maxInputBytes = parserInputBytes(settings.max_parser_input_mb);
    const unsatisfied = new Set<string>();
    for (const id of stages) {
      schedule?.checkpoint();
      const stage = config.stages.get(id)!;
      const blockedBy = (stage.value.depends_on ?? []).filter((dependency) => unsatisfied.has(dependency));
      if (blockedBy.length) {
        run.blockedStages.push({ id, reason: "dependency_failed", blocked_by: blockedBy, duration_ms: 0 });
        unsatisfied.add(id);
        continue;
      }
      const reason = run.narrowRequests.get(id);
      if (reason !== undefined) {
        run.recordNarrowing(id, reason);
        continue;
      }
      const inherited = run.incrementalCandidates.get(id);
      if (inherited) {
        results.push(inherited);
        continue;
      }
      run.phase = "stage " + id;
      const stageStarted = performance.now();
      const action = config.actions.get(stage.value.action)!;
      const maxAttempts = 1 + (stage.value.flaky_retries ?? 0);
      let attempts = 0;
      let code: number;
      let child: { started: boolean; termination?: string };
      let startupError: unknown;
      // Preserve the last real failure if an additional launch is rejected. The abort journal
      // then carries the startup diagnostic separately from the stage result.
      let previous:
        | { code: number; termination?: string; log: ReturnType<VerificationRun["finishLog"]> }
        | undefined;
      for (;;) {
        schedule?.checkpoint();
        child = { started: false };
        try {
          run.checkForbiddenPaths?.();
          code = runInstanceStage(root, id, {
            checkout: dir,
            head: snap.head,
            task: snap.task_id,
            repo: snap.repo,
            config,
            environment,
            timeoutMs: effectiveStageTimeout(stage.value, settings),
            env: baseEnv,
            stageInputs: run.stageInputs,
            log: run.log(run.phase),
            launch: execution!.stages.get(id)!.launch,
            onResult: (result) => {
              child = result;
            },
          });
        } catch (error) {
          if (!previous) throw error;
          startupError = error;
          code = 1;
        }
        schedule?.checkpoint();
        if (child.started) attempts++;
        if (
          !child.started ||
          !Number.isInteger(code) ||
          code === 0 ||
          child.termination ||
          attempts === maxAttempts
        )
          break;
        // Keep each failed attempt's own journal. The final parser and waiver must only see the final log.
        const failure = run.finishLog(run.phase, true);
        previous = { code, termination: child.termination, log: failure };
        console.error(
          redactSecrets(
            `Verification stage ${id} attempt ${attempts} exited ${code}; retrying (${attempts + 1}/${maxAttempts}). ${failure.log_path}`,
          ),
        );
      }
      const { started } = child;
      if (!started) {
        startupError ??= new Error(child.termination || "Verification command did not start");
        if (!previous) throw startupError;
        code = previous.code;
      }
      const termination = started ? child.termination : previous!.termination;
      const recovered = attempts > 1 && started && code === 0 && !termination;
      const result: StageResult = {
        kind: "verify",
        stage: id,
        action: stage.value.action,
        command: ["forge", "instance", "run", id],
        options_sha256: sha256Hex(JSON.stringify([action.value, stage.value.options])),
        exit_code: code,
        ...(attempts > 1 && {
          attempts,
          ...(recovered && { flaky_recovered: true as const }),
        }),
        ...run.incrementalProofs.get(id),
        ...run.incrementalDiagnostics.get(id),
        termination,
        ...(started
          ? run.finishLog(run.phase, code !== 0 || !!termination, false, {
              checkout: dir,
              maxInputBytes,
              bindParser: () => execution!.parser(id),
            })
          : previous!.log),
      };
      const parserError = execution?.parserBindingError(id);
      if (parserError)
        result.output_excerpt = [result.output_excerpt, redactSecrets(parserError)]
          .filter(Boolean)
          .join("\n");
      if (!started) {
        result.duration_ms = Math.round(performance.now() - stageStarted);
        results.push(result);
        throw startupError;
      }
      if (recovered)
        console.error(redactSecrets(`Verification stage ${id} recovered after ${attempts} attempts.`));
      const targeted =
        code !== 0 && !termination ? targetedTestReceipt(ledger, snap, snap.floors.test) : undefined;
      const waiver =
        run.profile === undefined &&
        !run.phaseBinding &&
        !run.fullScope &&
        code !== 0 &&
        termination === "" &&
        waiverForStage(
          listWaivers(ledger, { task: snap.task_id }),
          snap,
          result,
          { policy_sha256: policyDigest, environment },
          targeted,
        );
      if (waiver)
        Object.assign(result, {
          waiver_id: waiver.waiver_id,
          waiver_approval_seq: waiver.approval_seq,
          ...(targeted !== undefined && { targeted_seq: targeted }),
        });
      result.duration_ms = Math.round(performance.now() - stageStarted);
      results.push(result);
      if ((code !== 0 || termination) && !waiver) {
        unsatisfied.add(id);
        if (settings.fail_fast) break;
      }
    }
  }
}
