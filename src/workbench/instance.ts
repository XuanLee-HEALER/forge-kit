import { existsSync } from "../shared/read-observer";
import { RuntimeConfigError } from "./runtime-config";
import { localPath } from "../shared/local-files";
import { deliverySettings, decodeModelsConfig, loadShipPolicy, loadWorkbenchConfig } from "./config";
import {
  decodeAction,
  decodeStage,
  resolveRuntimeBindings,
  validateStageRefs,
  validateStageDependencies,
  validateVerificationStageOrder,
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
import { decodeEngineering } from "./instance-engineering";
import { decodeSecurity } from "./instance-security";
import { resolveCommitPolicy } from "./instance-commit-policy";
import { resolvePrTemplate } from "./instance-pr-template";
import { decodeHarnesses } from "./instance-harnesses";
import { resolveRunsCleanup } from "./instance-runs-cleanup";
import {
  decodeVerificationSettings,
  resolveVerificationForRepo,
  validateVerificationFields,
  verificationDirectory,
} from "./instance-verification";
import { findKitRoot } from "./kit-root";
import { CORE_SKILLS, installedSkill, planSkill, readCoreSkill, skillSources } from "../assets/skills";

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
export { CORE_SKILLS } from "../assets/skills";

/** Resolve instance settings in validation order before loading installed or release skill projections. */
export function resolveInstanceSettings(root: string, verificationProjection = false) {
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
  const harnesses = decodeHarnesses(root, repos, ext.harnesses, file, loc + ".harnesses");
  const techStack = decodeTechStack(root, file, ext.tech_stack, repos);
  const engineering = decodeEngineering(file, ext, repos);
  const security = decodeSecurity(file, ext, repos);
  const prTemplate = resolvePrTemplate(root, snapshot)?.item;
  const commitPolicy = resolveCommitPolicy(root, snapshot)?.item;
  const runsCleanup = verificationProjection ? undefined : resolveRunsCleanup(root, snapshot);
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
  validateStageDependencies(stages, actions, loc + ".stages");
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
    (refs, path) =>
      validateVerificationStageOrder(
        stages,
        validateStageRefs(stages, actions, refs, path, "verification"),
        path,
      ),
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
    const defaults = resolveVerificationForRepo({ verification }, repo);
    for (const profile of [undefined, ...Object.keys(defaults.profiles)]) {
      const { stages: verificationStages, prepare } =
        profile === undefined ? defaults : resolveVerificationForRepo({ verification }, repo, profile);
      const context =
        profile === undefined
          ? `Repository "${repo}"`
          : `Repository "${repo}", verification profile "${profile}"`;
      for (const id of verificationStages) {
        const { action, failure_parser } = stages.get(id)!.value;
        for (const actionId of failure_parser ? [action, failure_parser] : [action]) {
          const action = actions.get(actionId)!;
          try {
            verificationDirectory(root, repo, action.value.cwd, repos);
          } catch (error) {
            throw new Error(
              `${context}, verification stage "${id}", ${loc}.actions.${action.id}.cwd: ${(error as Error).message}`,
            );
          }
        }
      }
      for (const id of prepare) {
        try {
          verificationDirectory(root, repo, actions.get(id)!.value.cwd, repos);
        } catch (error) {
          throw new Error(
            `${context}, verification prepare action "${id}", ${loc}.actions.${id}.cwd: ${(error as Error).message}`,
          );
        }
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
    // Preserve the declared labels for diagnostic redaction before path canonicalization.
    repoAliases: snapshot.repos,
    runtime,
    techStack,
    harnesses,
    engineering,
    security,
    get runsCleanup() {
      return runsCleanup ?? resolveRunsCleanup(root, snapshot);
    },
    ...(review && { review }),
    ...(prTemplate && { prTemplate }),
    ...(commitPolicy && { commitPolicy }),
  };
}

// An explicit release is an installer input. An installed command uses the projections
// published together with its lock, even when the releasing checkout moves or advances.
export function resolveInstance(root: string, kitRoot?: string, verificationProjection = false) {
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
  const settings = resolveInstanceSettings(root, verificationProjection);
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
  return Object.assign(settings, { skills, skillPlans });
}

/** Verification owns its cleanup hook separately; unrelated settings retain strict validation. */
export function resolveVerificationInstance(root: string) {
  return resolveInstance(root, undefined, true);
}
