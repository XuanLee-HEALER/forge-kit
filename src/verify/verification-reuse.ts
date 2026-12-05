import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { CheckoutGitlink } from "./verification-gitlinks";

// Stage executables are bound by the policy. Git and Bun also prepare the checkout.
export function verificationReuseKey(
  policy: string,
  offline: boolean,
  fixtures: Record<string, string>,
  worktree?: { checkout: string; gitlinks: CheckoutGitlink[] },
) {
  const commands = [process.execPath, "git"];
  const tools = commands.map((command) => {
    const path = Bun.which(command, { PATH: process.env.PATH });
    const stat = path && statSync(path, { throwIfNoEntry: false });
    return stat ? [path, stat.size, stat.mtimeMs] : [command, null];
  });
  return createHash("sha256")
    .update(
      JSON.stringify([
        1,
        Bun.version,
        process.platform,
        process.arch,
        policy,
        offline,
        tools,
        process.env.PATH,
        process.env.LANG,
        process.env.BUN_INSTALL_CACHE_DIR,
        Object.entries(fixtures).sort(),
        ...(worktree ? [worktree] : []),
      ]),
    )
    .digest("hex");
}
