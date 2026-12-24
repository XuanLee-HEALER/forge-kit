import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readChangedCommitPaths } from "../../git/changed-paths";
import { sha256Hex } from "../../shared/hash";
import { matchesGlob } from "../../shared/path";
import type { resolveInstance } from "../../workbench/instance";
import { createTemporaryDirectory } from "../isolation/verification-temp";
import type { VerificationRun } from "./verification-run";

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

/** Resolve the immutable diff, canonical manifest bytes and policy-ordered stage selection together. */
export function verificationSelection(
  dir: string,
  base: string | null,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
) {
  const paths = readChangedCommitPaths(dir, base, head);
  const bytes = Buffer.from(paths.length ? paths.join("\n") + "\n" : "", "utf8");
  const receipt: VerificationSelection = {
    base_sha: base!,
    changed_files_sha256: sha256Hex(bytes),
    selected_stages: [],
    skipped_stages: [],
  };
  for (const id of new Set(stages)) {
    const condition = config.stages.get(id)!.value.when_globs;
    if (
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

/** Create a private read-only manifest whose directory belongs to the verification run. */
export function writeVerificationManifest(run: VerificationRun, bytes: Uint8Array) {
  run.temporary ??= createTemporaryDirectory(run.snap.dir);
  const changedFilesFile = join(run.temporary, "changed-files");
  writeFileSync(changedFilesFile, bytes, { flag: "wx", mode: 0o600 });
  chmodSync(changedFilesFile, 0o400);
  return changedFilesFile;
}
