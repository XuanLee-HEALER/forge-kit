import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readChangedCommitPaths } from "../../git/changed-paths";
import { selectVerificationStages } from "../../verification-contracts/stage-selection";
import type { resolveInstance } from "../../workbench/instance";

/** Read the immutable Git diff before computing the shared selection contract. */
export function verificationSelection(
  dir: string,
  base: string | null,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  stages: string[],
  requested?: readonly string[],
) {
  return selectVerificationStages(readChangedCommitPaths(dir, base, head), base!, config, stages, requested);
}

/** Create a read-only manifest in the caller's private temporary directory. */
export function writeVerificationManifest(temporary: string, bytes: Uint8Array) {
  const changedFilesFile = join(temporary, "changed-files");
  writeFileSync(changedFilesFile, bytes, { flag: "wx", mode: 0o600 });
  chmodSync(changedFilesFile, 0o400);
  return changedFilesFile;
}
