import { runInstanceStage } from "./instance-stage-runner";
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
    });
    return;
  }
  if (config) {
    const settings = resolveVerificationForRepo(config, snap.repo);
    const maxInputBytes = parserInputBytes(settings.max_parser_input_mb);
    const unsatisfied = new Set<string>();
    for (const id of stages) {
      schedule?.checkpoint();
      const stage = config.stages.get(id)!;
      const blockedBy = (stage.value.depends_on ?? []).filter((dependency) => unsatisfied.has(dependency));
      if (blockedBy.length) {
        run.blockedStages.push({ id, reason: "dependency_failed", blocked_by: blockedBy });
        unsatisfied.add(id);
        continue;
      }
      const inherited = run.incrementalCandidates.get(id);
      if (inherited) {
        results.push(inherited);
        continue;
      }
      run.phase = "stage " + id;
      const action = config.actions.get(stage.value.action)!;
      let termination: string | undefined;
      let started = false;
      const code = runInstanceStage(root, id, {
        checkout: dir,
        head: snap.head,
        task: snap.task_id,
        repo: snap.repo,
        config,
        environment,
        env: baseEnv,
        stageInputs: run.stageInputs,
        log: run.log(run.phase),
        launch: execution!.stages.get(id)!.launch,
        onResult: (result) => {
          termination = result.termination;
          started = result.started;
        },
      });
      schedule?.checkpoint();
      if (!started) throw new Error(termination || "Verification command did not start");
      const result: StageResult = {
        kind: "verify",
        stage: id,
        action: stage.value.action,
        command: ["forge", "instance", "run", id],
        options_sha256: sha256Hex(JSON.stringify([action.value, stage.value.options])),
        exit_code: code,
        ...run.incrementalProofs.get(id),
        termination,
        ...run.finishLog(run.phase, code !== 0 || !!termination, false, {
          checkout: dir,
          maxInputBytes,
          bindParser: () => execution!.parser(id),
        }),
      };
      const parserError = execution?.parserBindingError(id);
      if (parserError)
        result.output_excerpt = [result.output_excerpt, redactSecrets(parserError)]
          .filter(Boolean)
          .join("\n");
      const targeted =
        code !== 0 && !termination ? targetedTestReceipt(ledger, snap, snap.floors.test) : undefined;
      const waiver =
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
      results.push(result);
      if ((code !== 0 || termination) && !waiver) {
        unsatisfied.add(id);
        if (settings.fail_fast) break;
      }
    }
  }
}
