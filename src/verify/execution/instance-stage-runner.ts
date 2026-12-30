import { realpathSync, writeSync } from "node:fs";
import { localPath } from "../../shared/local-files";
import { locateRepo } from "../../workbench/locate-repo";
import { resolveInstance } from "../../workbench/instance";
import { diagnoseActionProgram, deliveryPurposes } from "../../workbench/instance-actions";
import {
  effectiveStageTimeout,
  projectDirectory,
  resolveVerificationForRepo,
  verificationStageCwd,
  type VerificationEnvironment,
} from "../../workbench/instance-verification";
import {
  VerificationLog,
  verificationLogDirectory,
} from "../../verification-runtime/execution/verification-log";
import type { VerificationLaunch } from "../../verification-runtime/execution/verification-launch";
import { bindVerificationAction } from "../../workflow/verification-action-execution";
import { instanceStageCommand, type VerificationStageInputs } from "./instance-stage-command";

/** Run a stage outside delivery. The verification caller owns any log it supplies and handles evidence publication. */
export function runInstanceStage(
  root: string,
  id: string,
  verification?: {
    checkout: string;
    head: string;
    task: string;
    repo: string;
    log: VerificationLog;
    env: NodeJS.ProcessEnv;
    environment: VerificationEnvironment;
    timeoutMs?: number;
    config: ReturnType<typeof resolveInstance>;
    stageInputs?: VerificationStageInputs;
    launch: (command: ReturnType<typeof instanceStageCommand>) => VerificationLaunch;
    onResult?: (result: ReturnType<VerificationLog["run"]>) => void;
  },
  onOutput?: (stdout: Uint8Array, stderr: Uint8Array) => void,
) {
  const cfg = verification?.config ?? resolveInstance(root),
    stage = cfg.stages.get(id);
  if (!stage) throw new Error(`Unknown stage ${id}`);
  if (stage.source === "core") throw new Error("Stage ship requires the authorized forge ship executor");
  const action = cfg.actions.get(stage.value.action)!;
  if (action.value.purpose === "parse") throw new Error(`Stage ${id} cannot run a parse action directly`);
  if (
    cfg.delivery.value.stages.includes(id) ||
    deliveryPurposes.has(action.value.purpose) ||
    /ship|deploy|deliver|release|prod.write/i.test(action.value.purpose)
  )
    throw new Error(`Stage ${id} requires the authorized forge ship executor`);
  let standalone: { directory: string; environment?: VerificationEnvironment } | undefined;
  let selected: ReturnType<typeof locateRepo> = null;
  if (!verification) {
    const { cwd, purpose } = action.value;
    if (purpose === "verify") {
      const owner = projectDirectory(cwd, cfg.repos);
      const current = locateRepo(root, process.cwd());
      const repo = owner || current?.repo;
      selected = repo && current?.repo !== repo ? locateRepo(root, localPath(root, repo)) : current;
      if (repo && !selected?.headSha) throw new Error("Cannot resolve verification checkout HEAD: " + repo);
      const environment = repo
        ? resolveVerificationForRepo(cfg, repo).environment
        : cfg.verification.value.environment;
      const directory =
        owner !== undefined && repo
          ? verificationStageCwd(root, repo, selected?.checkoutDir ?? localPath(root, repo), cwd, cfg.repos)
          : localPath(root, cwd);
      standalone = { directory, environment };
    } else
      diagnoseActionProgram(
        root,
        cfg.repos,
        action.value,
        `${action.source} extensions.actions.${action.id}`,
      );
  }
  const command = instanceStageCommand(root, id, cfg, verification, standalone);
  const { argv, cwd, env } = command;
  if (action.value.purpose !== "verify" && !verification)
    return (
      Bun.spawnSync(argv, { cwd, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exitCode ?? 1
    );
  const settings = cfg.verification.value;
  const log =
    verification?.log ??
    new VerificationLog(verificationLogDirectory(root, settings.failure_log_retention_days));
  try {
    const checkout = selected?.checkoutDir ?? root;
    const launch = verification
      ? verification.launch(command)
      : bindVerificationAction(
          {
            root: realpathSync.native(root),
            repo: selected?.repo ?? ".",
            head: selected?.headSha ?? "",
            selectedDir: checkout,
            checkout,
            repos: cfg.repos,
            environment: standalone!.environment!,
          },
          action.value,
          command,
          undefined,
          selected ? undefined : { target: "instance", path: realpathSync.native(cwd) },
        ).launch();
    const selection = selected ? resolveVerificationForRepo(cfg, selected.repo) : settings;
    const timeoutMs = effectiveStageTimeout(stage.value, {
      timeout_ms: verification?.timeoutMs ?? selection.timeout_ms,
    });
    const result = log.run(argv, cwd, env, timeoutMs, launch);
    verification?.onResult?.(result);
    if (onOutput) log.read(0, (chunk) => onOutput(chunk, Buffer.alloc(0)));
    if (!verification) {
      if (!result.code && !onOutput) log.read(0, (chunk) => writeSync(1, chunk));
      const meta = log.finish(result.code !== 0);
      if (result.code) console.error(id, "exit", result.code, meta.output_excerpt, meta.log_path);
    }
    return result.code;
  } finally {
    if (!verification) log.dispose();
  }
}
