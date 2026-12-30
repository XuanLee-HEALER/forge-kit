import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Own the temporary store for the duration of a synchronous operation, including failure cleanup. */
export function withTemporaryObjects<T>(root: string, prefix: string, operation: (dir: string) => T): T {
  const dir = mkdtempSync(join(root, prefix));
  try {
    return operation(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
