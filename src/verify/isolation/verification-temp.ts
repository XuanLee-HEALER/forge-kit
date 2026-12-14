import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPathWithin } from "../../shared/fs-safe";

/** Allocate a verification temp directory outside the candidate checkout. The caller removes it. */
export function createTemporaryDirectory(checkout: string) {
  const parent = realpathSync(tmpdir());
  if (isPathWithin(realpathSync(checkout), parent))
    throw new Error(
      "Verification needs a temporary directory outside the target checkout; set TMPDIR to an external directory",
    );
  return mkdtempSync(join(parent, "forge-verify-"));
}
