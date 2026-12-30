import type { IsolatedTreeEntry } from "../../git/pinned-tree";
import { realpathSync } from "node:fs";
import type { resolveInstance } from "../../workbench/instance";
import { instanceStageCommand, type VerificationStageInputs } from "./instance-stage-command";
import { verificationStageCwd, type VerificationEnvironment } from "../../workbench/instance-verification";
import { bindFailureParser } from "../../verification-runtime/failure-parser/failure-parser-execution";
import { failureParserPolicy } from "../../workflow/failure-parser-policy";
import { bindVerificationAction } from "../../workflow/verification-action-execution";
import { verificationProgramRoots } from "../../verification-runtime/execution/verification-program-witness";

type ActionBinding = ReturnType<typeof bindVerificationAction>;
type Checkout = { dir: string; baseEnv: NodeJS.ProcessEnv };
type Run = {
  root: string;
  snap: { task_id: string; repo: string; head: string; dir: string };
  phase: string;
  stageInputs?: VerificationStageInputs;
  schedule?: { checkpoint(): void };
};

/** Construct the final isolated prepare command, in the same environment used by preflight and launch. */
export function prepareCommand(
  run: Run,
  config: ReturnType<typeof resolveInstance>,
  checkout: Checkout,
  id: string,
  offline: boolean,
) {
  const { root, snap } = run;
  const { dir, baseEnv } = checkout;
  const { argv, cwd } = config.actions.get(id)!.value;
  try {
    return {
      argv,
      cwd: verificationStageCwd(root, snap.repo, dir, cwd, config.repos),
      env: {
        ...baseEnv,
        FORGE_VERIFY_CHECKOUT: dir,
        FORGE_VERIFY_SHA: snap.head,
        FORGE_VERIFY_ENVIRONMENT: "isolated",
        ...(offline && { FORGE_VERIFY_OFFLINE: "1" }),
      },
    };
  } catch (error) {
    throw new Error(
      `Repository "${snap.repo}", prepare action "${id}", extensions.actions.${id}.cwd: ${(error as Error).message}`,
    );
  }
}

/** Preflight configured invocations in policy order and carry their original proofs into execution. */
export function verificationCommandPlan(
  run: Run,
  config: ReturnType<typeof resolveInstance>,
  checkout: Checkout,
  environment: VerificationEnvironment,
  prepare: string[],
  stages: string[],
  offline: boolean,
  staticObservation = false,
  isolatedTree?: ReadonlyMap<string, IsolatedTreeEntry>,
) {
  const { snap, schedule } = run;
  const scope = {
    root: realpathSync.native(run.root),
    repo: snap.repo,
    head: snap.head,
    selectedDir: snap.dir,
    checkout: checkout.dir,
    repos: config.repos,
    environment,
    isolatedTree,
  };
  const roots = verificationProgramRoots(scope);
  const preparations = new Map<string, ActionBinding>();
  const stageBindings = new Map<string, ActionBinding>();
  const parsers = new Map<string, ReturnType<typeof bindFailureParser> | Error>();
  const keys: unknown[] = [];
  for (const id of prepare) {
    run.phase = "prepare preflight";
    schedule?.checkpoint();
    const command = prepareCommand(run, config, checkout, id, offline);
    try {
      const binding = bindVerificationAction(scope, config.actions.get(id)!.value, command, roots);
      preparations.set(id, binding);
      keys.push(["prepare", id, binding.key]);
    } catch (error) {
      throw new Error(`Verification prepare action "${id}": ${(error as Error).message}`);
    }
  }
  for (const id of stages) {
    run.phase = "stage " + id;
    schedule?.checkpoint();
    const stage = config.stages.get(id)!.value;
    const command = instanceStageCommand(run.root, id, config, {
      ...scope,
      task: snap.task_id,
      env: checkout.baseEnv,
      stageInputs: run.stageInputs,
      staticObservation,
    });
    const binding = bindVerificationAction(scope, config.actions.get(stage.action)!.value, command, roots);
    stageBindings.set(id, binding);
    keys.push(["stage", id, binding.key]);
    if (stage.failure_parser) {
      try {
        const parser = failureParserPolicy(
          scope.root,
          snap.repo,
          snap.head,
          config,
          stage.failure_parser,
          snap.dir,
        );
        const bound = bindFailureParser(
          scope,
          (observeInput) => parser.execution(checkout.dir, observeInput),
          parser.checkCommand,
          roots,
        );
        parsers.set(id, bound);
        keys.push(["parser", id, bound.key]);
      } catch (error) {
        // A stage can still produce a real failure, but it cannot reuse or publish success.
        parsers.set(id, new Error(`Failure parser "${stage.failure_parser}": ${(error as Error).message}`));
      }
    }
  }
  return {
    keys: [...parsers.values()].some((parser) => parser instanceof Error) ? undefined : keys,
    preparations,
    stages: stageBindings,
    /** Report the original parser binding error without re-running the parser or changing its evidence. */
    parserBindingError(id: string) {
      const parser = parsers.get(id);
      return parser instanceof Error ? parser.message : undefined;
    },
    /** Resolve a configured parser only if its original execution witnesses still match. */
    parser(id: string) {
      const parser = parsers.get(id);
      if (parser instanceof Error) throw parser;
      return parser?.recheck();
    },
    /** Check the complete invocation again before reusing or publishing success. */
    recheck(allowMissingParser = false) {
      const currentRoots = verificationProgramRoots(scope);
      for (const binding of preparations.values()) binding.launch(undefined, currentRoots);
      for (const binding of stageBindings.values()) binding.launch(undefined, currentRoots);
      for (const parser of parsers.values()) {
        if (parser instanceof Error) {
          if (!allowMissingParser) throw parser;
        } else parser.recheck(currentRoots);
      }
    },
  };
}
