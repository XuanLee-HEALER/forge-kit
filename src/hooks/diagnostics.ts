import { appendFileSync, closeSync, constants, fstatSync } from "node:fs";
import { trimUtf8 } from "../ledger/memory/memory-text";
import { withBoundDirectory } from "../shared/fs-safe-directory";
import { redactSecrets } from "../shared/redact";

/** Record a bounded hook diagnostic when the workbench log can be opened safely. */
export function logHookError(root: string, message: string): void {
  try {
    const safe = trimUtf8(redactSecrets(message).replace(/[\u0000-\u001f\u007f-\u009f]/g, " "), 512);
    withBoundDirectory(root, [".workbench", "ledger"], (directory) => {
      const fd = directory.open(
        "hook-errors.log",
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK,
        0o600,
      );
      if (fd === undefined) return;
      try {
        const identity = fstatSync(fd);
        if (identity.isFile() && identity.nlink === 1)
          appendFileSync(fd, `${new Date().toISOString()} [ledger-hook] ${safe}\n`);
      } finally {
        closeSync(fd);
      }
    });
  } catch {
    // Ledger hooks must allow the underlying action even if diagnostics cannot be written.
  }
}
