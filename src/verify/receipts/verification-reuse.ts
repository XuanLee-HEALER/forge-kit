import { sha256Hex } from "../../shared/hash";
import {
  verificationFileKey,
  verificationFileVersion,
} from "../../verification-runtime/execution/verification-launch";
import type { CheckoutGitlink } from "../isolation/verification-gitlinks";

/** Bind a receipt to execution tools, offline mode, fixtures and the original worktree when used. */
export function verificationReuseKey(
  policy: string,
  changes: { repo: string; base: string; head: string; sha256: string },
  offline: boolean,
  fixtures: Record<string, string>,
  worktree?: { checkout: string; gitlinks: CheckoutGitlink[] },
  witnesses?: unknown[],
) {
  const commands = [process.execPath, "git"];
  const tools = commands.map((command) => {
    const path = Bun.which(command, { PATH: process.env.PATH });
    if (!path) throw new Error("Verification tool is unavailable: " + command);
    return verificationFileKey(verificationFileVersion(path));
  });
  return sha256Hex(
    JSON.stringify([
      4,
      changes,
      witnesses,
      Bun.version,
      process.platform,
      process.arch,
      policy,
      offline,
      tools,
      process.env.PATH,
      process.env.LANG,
      // Worktree stages inherit this setting. Isolated commands do not.
      worktree ? process.env.BUN_INSTALL_CACHE_DIR : undefined,
      Object.entries(fixtures).sort(),
      ...(worktree ? [worktree] : []),
    ]),
  );
}
