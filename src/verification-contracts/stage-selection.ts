import { sha256Hex } from "../shared/hash";
import { matchesGlob } from "../shared/path";
import type { resolveInstance } from "../workbench/instance";

export interface VerificationSelection {
  base_sha: string;
  changed_files_sha256: string;
  selected_stages: string[];
  skipped_stages: { id: string; reason: "no_matching_changes" }[];
}

/** Historical unbound receipts are eligible only when the original stage policy is unconditional. */
export function hasConditionalVerificationStages(
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
) {
  return stages.some((id) => config.stages.get(id)!.value.when_globs !== undefined);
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
) {
  const bytes = Buffer.from(paths.length ? paths.join("\n") + "\n" : "", "utf8");
  const receipt: VerificationSelection = {
    base_sha: base,
    changed_files_sha256: sha256Hex(bytes),
    selected_stages: [],
    skipped_stages: [],
  };
  if (requested) {
    receipt.selected_stages = phaseStageClosure(config, stages, requested);
    return { bytes, receipt };
  }
  for (const id of new Set(stages)) {
    const stage = config.stages.get(id)!.value;
    const condition = stage.when_globs;
    if (
      stage.always === true ||
      !condition ||
      condition.some((glob) =>
        paths.some((path) => matchesGlob(path, glob, true, { posixPath: true, matchNewlines: true })),
      )
    )
      receipt.selected_stages.push(id);
    else receipt.skipped_stages.push({ id, reason: "no_matching_changes" });
  }
  return { bytes, receipt };
}
