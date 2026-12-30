import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeMaybePath } from "../../shared/path";
import { isPathWithin } from "../../shared/fs-safe";

/** Allocate a verification temp directory outside the candidate checkout. The caller removes it. */
export function createTemporaryDirectory(checkout: string, fixtureRoot?: string) {
  const checkoutRoot = realpathSync(checkout);
  let parent = realpathSync(tmpdir());
  const checkParent = (directory: string) => {
    if (isPathWithin(checkoutRoot, directory))
      throw new Error(
        "Verification needs a temporary directory outside the target checkout; set TMPDIR to an external directory",
      );
  };
  checkParent(parent);
  // A fixture snapshot must be outside all task runs so concurrent cleanup cannot reclaim it.
  if (fixtureRoot && isPathWithin(canonicalizeMaybePath(join(fixtureRoot, ".workbench", "runs")), parent)) {
    parent = realpathSync("/tmp");
    checkParent(parent);
  }
  return mkdtempSync(join(parent, "forge-verify-"));
}
