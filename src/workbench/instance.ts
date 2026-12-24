import { realpathSync, writeSync } from "node:fs";
import { existsSync } from "../shared/read-observer";
import { locateRepo } from "./locate-repo";
import { RuntimeConfigError } from "../rt/config";
import { localPath } from "../shared/local-files";
import { VerificationLog, verificationLogDirectory } from "../verify/execution/verification-log";
import { bindVerificationAction } from "../verify/execution/verification-action-execution";
import type { VerificationLaunch } from "../verify/execution/verification-launch";
import { instanceStageCommand, type VerificationStageInputs } from "./instance-stage-command";
import { deliverySettings, decodeModelsConfig, loadShipPolicy, loadWorkbenchConfig } from "./config";
import {
  decodeAction,
  decodeStage,
  diagnoseActionProgram,
  deliveryPurposes,
  resolveRuntimeBindings,
  validateStageRefs,
  type Action,
  type Stage,
} from "./instance-actions";
import {
  instanceId,
  known,
  load,
  readInstanceConfig,
  record,
  str,
  strings,
  type Effective,
} from "./instance-config";
import { decodeReviewSettings, decodeTechStack, type ReviewSettings } from "./instance-policy";
import { resolveCommitPolicy } from "./instance-commit-policy";
import { resolvePrTemplate } from "./instance-pr-template";
import { resolveRunsCleanup } from "./instance-runs-cleanup";
import {
  decodeVerificationSettings,
  projectDirectory,
  resolveVerificationForRepo,
  validateVerificationFields,
  verificationDirectory,
  verificationStageCwd,
  type VerificationEnvironment,
} from "./instance-verification";
import { findKitRoot } from "./kit-root";
import { CORE_SKILLS, installedSkill, planSkill, readCoreSkill, skillSources } from "./skills";

export { localPath, readRequired } from "../shared/local-files";
export { resolveRuntimeInstance } from "./instance-actions";
export { loadTaskTechStack, type ReviewSettings, type TechStackRule } from "./instance-policy";
export {
  isProjectVerification,
  missingVerificationStages,
  resolveVerificationForRepo,
  verificationDirectory,
  verificationStageCwd,
  type VerificationEnvironment,
} from "./instance-verification";
export { CORE_SKILLS } from "./skills";

/** Resolve instance settings in validation order before loading installed or release skill projections. */
export function resolveInstanceSettings(root: string) {
  const snapshot = readInstanceConfig(root);
  const { file, ext, loc, section } = snapshot;
  const optionalSkips = new Set<string>();
  if (ext.optional_skips !== undefined) {
    const allowed = [
      "runtime",
      "review",
      "skill_addenda",
      "failure_parser",
      "tech_stack",
      "pr_template",
      "runs_cleanup",
    ];
    if (!Array.isArray(ext.optional_skips)) throw new Error(loc + ".optional_skips must be an array");
    for (const [index, name] of ext.optional_skips.entries()) {
      const field = loc + ".optional_skips[" + index + "]";
      if (!allowed.includes(name))
        throw new Error(
          field + " has invalid value " + String(name) + "; expected one of " + allowed.join(", "),
        );
      if (optionalSkips.has(name)) throw new Error(field + " repeats " + name);
      optionalSkips.add(name);
    }
  }
  const review: Effective<ReviewSettings> | undefined = Object.hasOwn(ext, "review")
    ? {
        kind: "review",
        id: "default",
        source: file,
        value: decodeReviewSettings(root, ext.review, `${loc}.review`),
      }
    : undefined;
  const { repos } = load(file, () => {
    try {
      return loadWorkbenchConfig(root);
    } catch (error) {
      if (ext.runtime === undefined) throw error;
      throw new RuntimeConfigError(
        "Invalid .workbench/workbench.yaml. Check its instance and policy settings",
      );
    }
  });
  const techStack = decodeTechStack(root, file, ext.tech_stack, repos);
  const prTemplate = resolvePrTemplate(root, snapshot)?.item;
  const commitPolicy = resolveCommitPolicy(root, snapshot)?.item;
  const runsCleanup = resolveRunsCleanup(root, snapshot);
  /** Decode named entries in input order and keep their source for diagnostics and inspection. */
  function values<T>(name: string, decode: (v: unknown, id: string) => T) {
    const map = new Map<string, Effective<T>>();
    for (const [id, v] of Object.entries(section(name))) {
      if (!instanceId.test(id)) throw new Error(`Invalid ID ${loc}.${name}.${id}`);
      map.set(id, { kind: name.slice(0, -1), id, value: decode(v, id), source: file });
    }
    return map;
  }
  const runtimeActions = new Map<string, Action>();
  const runtime = resolveRuntimeBindings(root, repos, ext, runtimeActions);
  const actions = values<Action>(
    "actions",
    (value, id) => runtimeActions.get(id) ?? decodeAction(root, repos, value, `${loc}.actions.${id}`),
  );
  const modelFile = process.env.FORGE_MODELS_TOML || localPath(root, ".workbench/models.toml");
  load(modelFile, (bytes) => decodeModelsConfig(Bun.TOML.parse(bytes.toString()), modelFile));
  load(localPath(root, ".workbench/ship-policy.yaml"), () => loadShipPolicy(root));
  const stages = values<Stage>("stages", (v, id) => decodeStage(v, `${loc}.stages.${id}`, actions));
  if (!stages.has("ship"))
    stages.set("ship", { kind: "stage", id: "ship", source: "core", value: { action: "ship", options: [] } });
  const v = section("verification");
  const d = deliverySettings(section("delivery"));
  // Validate keys in both sections before validating their values.
  validateVerificationFields(v, loc + ".verification");
  known(d, ["endpoint", "stages"], loc + ".delivery");
  const verification = decodeVerificationSettings(
    root,
    repos,
    v,
    loc + ".verification",
    ext.verification === undefined ? "core" : file,
    actions,
    (refs, path) => validateStageRefs(stages, actions, refs, path, "verification"),
  );
  const delivery = {
    kind: "delivery",
    id: "default",
    source: ext.delivery === undefined ? "core" : file,
    value: {
      endpoint: str(d.endpoint === undefined ? "pr" : d.endpoint, loc + ".delivery.endpoint"),
      stages: validateStageRefs(
        stages,
        actions,
        d.stages === undefined ? ["ship"] : strings(d.stages, loc + ".delivery.stages"),
        loc + ".delivery.stages",
        "delivery",
      ),
    },
  };
  for (const repo of repos) {
    const { stages: verificationStages, prepare } = resolveVerificationForRepo({ verification }, repo);
    for (const id of verificationStages) {
      const { action, failure_parser } = stages.get(id)!.value;
      for (const actionId of failure_parser ? [action, failure_parser] : [action]) {
        const action = actions.get(actionId)!;
        try {
          verificationDirectory(root, repo, action.value.cwd, repos);
        } catch (error) {
          throw new Error(
            `Repository "${repo}", verification stage "${id}", ${loc}.actions.${action.id}.cwd: ${(error as Error).message}`,
          );
        }
      }
    }
    for (const id of prepare) {
      try {
        verificationDirectory(root, repo, actions.get(id)!.value.cwd, repos);
      } catch (error) {
        throw new Error(
          `Repository "${repo}", verification prepare action "${id}", ${loc}.actions.${id}.cwd: ${(error as Error).message}`,
        );
      }
    }
  }
  const sources = skillSources(section("skills"), loc + ".skills");
  return {
    actions,
    stages,
    optionalSkips,
    skillSources: sources,
    verification,
    delivery,
    repos,
    runtime,
    techStack,
    runsCleanup,
    ...(review && { review }),
    ...(prTemplate && { prTemplate }),
    ...(commitPolicy && { commitPolicy }),
  };
}

// An explicit release is an installer input. An installed command uses the projections
// published together with its lock, even when the releasing checkout moves or advances.
export function resolveInstance(root: string, kitRoot?: string) {
  const lockPath = localPath(root, ".workbench/kit-lock.json");
  const installed =
    !kitRoot && existsSync(lockPath)
      ? load(lockPath, (bytes) => {
          const lock = record(JSON.parse(bytes.toString()), "kit-lock");
          return {
            managed_files: record(lock.managed_files, "managed_files"),
            kit_version: lock.kit_version,
            skill_customizations:
              lock.skill_customizations === undefined
                ? undefined
                : record(lock.skill_customizations, "skill_customizations"),
            skill_overrides:
              lock.skill_overrides === undefined
                ? undefined
                : record(lock.skill_overrides, "skill_overrides"),
          };
        })
      : undefined;
  if (!installed && !kitRoot) kitRoot = findKitRoot();
  const settings = resolveInstanceSettings(root);
  const skills = new Map<string, ReturnType<typeof planSkill>["item"]>();
  const skillPlans = new Map<string, ReturnType<typeof planSkill>>();
  for (const id of CORE_SKILLS) {
    const source = settings.skillSources.get(id);
    if (installed) {
      const item = installedSkill(root, id, installed, source);
      if (item) skills.set(id, item);
    } else {
      const plan = planSkill(root, id, readCoreSkill(kitRoot!, id), source);
      skills.set(id, plan.item);
      skillPlans.set(id, plan);
    }
  }
  return { ...settings, skills, skillPlans };
}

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
    const result = log.run(argv, cwd, env, settings.timeout_ms, launch);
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
