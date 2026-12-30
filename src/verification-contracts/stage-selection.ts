import { sha256Hex } from "../shared/hash";
import { matchesGlob } from "../shared/path";
import {
  preparationAffected,
  stageInputsAffected,
  stagePathMatches,
  type SelectionContext,
} from "./stage-inputs";
import type { resolveInstance } from "../workbench/instance";

export interface VerificationSelection {
  selection_version?: 2;
  base_sha: string;
  changed_files_sha256: string;
  selected_stages: string[];
  skipped_stages: { id: string; reason: "no_matching_changes"; duration_ms?: 0 }[];
}

/** Historical unbound receipts are eligible only when the original stage policy is unconditional. */
export function hasConditionalVerificationStages(
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
) {
  return stages.some((id) => {
    const stage = config.stages.get(id)!.value;
    return stage.when_globs !== undefined || stage.exclude_globs !== undefined;
  });
}

/** Resolve requested stages and their transitive dependencies in configured execution order. */
export function phaseStageClosure(
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
  requested: readonly string[],
) {
  const configured = new Set(stages);
  const selected = new Set<string>();
  function visit(id: string) {
    if (!configured.has(id) || !id) throw new Error("Unknown verification stage: " + id);
    if (selected.has(id)) return;
    selected.add(id);
    for (const dependency of config.stages.get(id)!.value.depends_on ?? []) visit(dependency);
  }
  if (!requested.length) throw new Error("Select at least one verification stage");
  for (const id of requested) visit(id);
  return [...configured].filter((id) => selected.has(id));
}

/** Build canonical manifest bytes and policy-ordered stage selection from an immutable changed path set. */
export function selectVerificationStages(
  paths: readonly string[],
  base: string,
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
  requested?: readonly string[],
  context?: SelectionContext,
) {
  const bytes = Buffer.from(paths.length ? paths.join("\n") + "\n" : "", "utf8");
  const receipt: VerificationSelection = {
    base_sha: base,
    changed_files_sha256: sha256Hex(bytes),
    selected_stages: [],
    skipped_stages: [],
  };
  const causal = context && context.version !== 1;
  if (causal) receipt.selection_version = 2;
  if (requested) {
    receipt.selected_stages = phaseStageClosure(config, stages, requested);
    return { bytes, receipt };
  }
  const impacted = new Set<string>();
  const prepareImpact =
    causal &&
    (context.environment ?? context.settings.environment) === "isolated" &&
    preparationAffected(context.root, context.repo, config, context.settings, paths);
  for (const id of new Set(stages)) {
    const stage = config.stages.get(id)!.value;
    const condition = stage.when_globs;
    if (causal) {
      // Only explicit causal impact propagates; an unconditional selection alone does not.
      if (
        prepareImpact ||
        ((stage.when_globs || stage.exclude_globs) && stagePathMatches(stage, paths)) ||
        stageInputsAffected(context.root, context.repo, config, id, paths) ||
        stage.depends_on?.some((dependency) => impacted.has(dependency))
      )
        impacted.add(id);
      if (stage.always || (!condition && !stage.exclude_globs) || impacted.has(id))
        receipt.selected_stages.push(id);
      else receipt.skipped_stages.push({ id, reason: "no_matching_changes", duration_ms: 0 });
      continue;
    }
    if (
      stage.always === true ||
      !condition ||
      condition.some((glob) =>
        paths.some((path) => matchesGlob(path, glob, true, { posixPath: true, matchNewlines: true })),
      )
    )
      receipt.selected_stages.push(id);
    else receipt.skipped_stages.push({ id, reason: "no_matching_changes", duration_ms: 0 });
  }
  return { bytes, receipt };
}
