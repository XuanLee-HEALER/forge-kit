import { listWaivers, targetedTestReceipt, waiverForStage } from "../../ledger/review/baseline-waivers";
import { sha256Hex } from "../../shared/hash";
import { redactArguments } from "../../shared/redact";
import {
  runInstanceStage,
  type VerificationEnvironment,
  type resolveInstance,
} from "../../workbench/instance";
import { lockedFailureParser } from "../../workbench/workflow-config";
import type { VerificationCheckout } from "../isolation/verification-checkout";
import type { StageResult, VerificationRun } from "./verification-run";
import { executableFor } from "./verification-runner";

/** Execute the targeted command or configured stages in order, stopping after the first unwaived failure. */
export function executeVerificationStages(
  run: VerificationRun,
  config: ReturnType<typeof resolveInstance> | undefined,
  stages: string[],
  { dir, baseEnv }: VerificationCheckout,
  environment: VerificationEnvironment,
  timeoutMs: number,
) {
  const { kind, argv, root, results, ledger, snap, schedule, policyDigest } = run;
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
    for (const id of stages) {
      schedule?.checkpoint();
      run.phase = "stage " + id;
      const stage = config.stages.get(id)!;
      const action = config.actions.get(stage.value.action)!;
      let termination: string | undefined;
      const code = runInstanceStage(root, id, {
        checkout: dir,
        head: snap.head,
        task: snap.task_id,
        repo: snap.repo,
        config,
        environment,
        env: baseEnv,
        log: run.log(run.phase),
        onResult: (result) => {
          termination = result.termination;
        },
      });
      schedule?.checkpoint();
      const result: StageResult = {
        kind: "verify",
        stage: id,
        action: stage.value.action,
        command: ["forge", "instance", "run", id],
        options_sha256: sha256Hex(JSON.stringify([action.value, stage.value.options])),
        exit_code: code,
        termination,
        ...run.finishLog(run.phase, code !== 0, false, {
          checkout: dir,
          bindParser: () =>
            stage.value.failure_parser
              ? lockedFailureParser(
                  root,
                  snap.repo,
                  snap.head,
                  config,
                  environment,
                  id,
                  snap.dir,
                  dir,
                  policyDigest!,
                )
              : undefined,
        }),
      };
      const waiver =
        code !== 0 &&
        termination === "" &&
        waiverForStage(
          listWaivers(ledger, { task: snap.task_id }),
          snap,
          result,
          { policy_sha256: policyDigest, environment },
          targetedTestReceipt(ledger, snap, snap.floors.test),
        );
      if (waiver)
        Object.assign(result, { waiver_id: waiver.waiver_id, waiver_approval_seq: waiver.approval_seq });
      results.push(result);
      if (code !== 0 && !waiver) break;
    }
  }
}
