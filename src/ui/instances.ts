import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReadLedger } from "./projections/ledger-reader";
import { realpathWithin, withBoundRegularFile } from "../shared/fs-safe";
import { observePath } from "../shared/read-observer";
import { UiError } from "./http/http-error";
import { ledgerError, rootOnline, withReadLedger } from "./projections/ledger-reader";
import { type Instance, readRegistrySnapshot } from "./registry";

export type InstanceSummary = Pick<Instance, "id" | "name" | "root"> & {
  online: boolean | null;
  active_task_count: number | null;
  kit_version: string | null;
  unavailable_reason: string | null;
};

/** Read the fixed registry with a retryable UI diagnostic, or use the isolated preview binding. */
export function instancesAt(path: string, preview?: Instance): Instance[] {
  return instanceSnapshot(path, preview).instances;
}

/** Return registrations and their shared version, or bind an isolated preview. */
export function instanceSnapshot(path: string, preview?: Instance) {
  if (preview) return { instances: [preview], revision: "preview" };
  try {
    const snapshot = readRegistrySnapshot(path);
    return { instances: snapshot.registry.instances, revision: snapshot.revision };
  } catch {
    throw new UiError(
      503,
      "registry_unavailable",
      "The UI registry is unavailable. Check it locally and retry.",
      true,
    );
  }
}

/** Read local kit metadata only from a verified root and bound regular lock file. */
function kitVersion(root: string): string | null {
  try {
    const workbench = join(root, ".workbench");
    observePath(workbench);
    if (!lstatSync(workbench).isDirectory()) return null;
    const path = join(root, ".workbench", "kit-lock.json");
    observePath(path);
    const stat = lstatSync(path);
    if (!stat.isFile() || realpathWithin(root, path) !== path) return null;
    observePath(path, "content");
    const lock = withBoundRegularFile(path, stat, (fd) => JSON.parse(readFileSync(fd, "utf8")));
    return typeof lock?.kit_version === "string" && lock.kit_version ? lock.kit_version : null;
  } catch {
    return null;
  }
}

/** List instance metadata, isolating offline roots and unreadable ledgers from healthy entries. */
export function summarizeInstance(instance: Instance, ledger?: ReadLedger): InstanceSummary {
  const { id, name, root } = instance;
  const online = rootOnline(root);
  let active_task_count: number | null = null;
  let unavailable_reason: string | null = null;
  if (online) {
    const count = (opened: ReadLedger) =>
      opened.db
        .query<{ total: number }, []>(
          "SELECT COUNT(*) AS total FROM tasks WHERE status IN ('OPEN','HANDED_OFF')",
        )
        .get()!.total;
    try {
      active_task_count = ledger ? count(ledger) : withReadLedger(root, count);
    } catch (error) {
      unavailable_reason = ledgerError(error).message;
    }
  } else {
    unavailable_reason =
      online === false ? "The instance root is missing." : "The instance root cannot be verified.";
  }
  return {
    id,
    name,
    root,
    online,
    active_task_count,
    kit_version: online ? kitVersion(root) : null,
    unavailable_reason,
  };
}
