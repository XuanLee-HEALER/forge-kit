import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { getSpecState } from "../../ledger/spec/spec-state";
import type { TaskReadAccess } from "../../ledger/types";
import { matchesGlob } from "../../shared/path";
import { loadShipPolicy } from "../../workbench/config";

/** Explain lock and policy matches without treating either advisory mark as an access decision. */
export function buildTaskFileMarks(ledger: TaskReadAccess, task: string, repo: string, warnings: string[]) {
  const frozen = getSpecState(ledger, task, { metadataOnly: true });
  let restricted: string[] = [];
  let forbidDbWrites = false;
  try {
    const file = join(ledger.workbenchRoot, ".workbench", "ship-policy.yaml");
    if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) throw new Error();
    const { policy } = loadShipPolicy(ledger.workbenchRoot);
    restricted = policy.forbidden_paths.map((glob) => glob.toLowerCase());
    forbidDbWrites = policy.forbid_db_rw;
  } catch {
    warnings.push("Fast-track restricted paths could not be read.");
  }
  return {
    locked(path: string) {
      return (
        Object.hasOwn(frozen.locked_test_files, repo + "/" + path) ||
        frozen.locked_test_globs.some((glob) => matchesGlob(path, glob))
      );
    },
    restricted(path: string) {
      return (
        restricted.some((glob) => matchesGlob(path.toLowerCase(), glob)) ||
        (forbidDbWrites && /\.sql$/i.test(path))
      );
    },
  };
}
