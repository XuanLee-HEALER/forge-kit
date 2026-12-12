import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "../ledger/store";
import { realpathWithin, withBoundRegularFile } from "../shared/fs-safe";
import { UiError } from "./http-error";
import { ledgerError, rootOnline, withReadLedger } from "./ledger-reader";
import { type Instance, readRegistry } from "./registry";

export type InstanceSummary = Pick<Instance, "id" | "name" | "root"> & {
  online: boolean | null;
  active_task_count: number | null;
  kit_version: string | null;
  unavailable_reason: string | null;
};

/** Read the fixed registry with a retryable UI diagnostic, or use the isolated preview binding. */
export function instancesAt(path: string, preview?: Instance): Instance[] {
  if (preview) return [preview];
  try {
    return readRegistry(path).instances;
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
    if (!lstatSync(join(root, ".workbench")).isDirectory()) return null;
    const path = join(root, ".workbench", "kit-lock.json");
    const stat = lstatSync(path);
    if (!stat.isFile() || realpathWithin(root, path) !== path) return null;
    const lock = withBoundRegularFile(path, stat, (fd) => JSON.parse(readFileSync(fd, "utf8")));
    return typeof lock?.kit_version === "string" && lock.kit_version ? lock.kit_version : null;
  } catch {
    return null;
  }
}

/** List instance metadata, isolating offline roots and unreadable ledgers from healthy entries. */
export function summarizeInstance(instance: Instance, ledger?: Ledger): InstanceSummary {
  const { id, name, root } = instance;
  const online = rootOnline(root);
  let active_task_count: number | null = null;
  let unavailable_reason: string | null = null;
  if (online) {
    const count = (opened: Ledger) =>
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
