import { existsSync, readFileSync, realpathSync } from "../shared/read-observer";
import { homedir } from "node:os";
import { join } from "node:path";

/** Report trust of installed hooks using Codex state; unavailable or unreadable settings remain unchecked. */
export function checkCodexHooksTrust(
  workbenchRoot: string,
  codexHome?: string,
): { checked: boolean; trustedCount: number; totalCount: number; hooksPath: string } {
  const hooksPath = join(workbenchRoot, ".codex", "hooks.json");
  let resolvedHooksPath = hooksPath;
  const homeDir = (codexHome ?? process.env.CODEX_HOME) || join(homedir(), ".codex");
  const configPath = join(homeDir, "config.toml");

  try {
    resolvedHooksPath = realpathSync(hooksPath);
    if (!existsSync(configPath)) {
      return { checked: false, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
    }
    const hooksJson = JSON.parse(readFileSync(resolvedHooksPath, "utf8")) as {
      hooks?: Record<string, Array<{ hooks?: unknown[] }>>;
    };
    let totalCount = 0;
    for (const groups of Object.values(hooksJson.hooks ?? {})) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        if (Array.isArray(g?.hooks)) totalCount += g.hooks.length;
      }
    }
    const parsedConfig = Bun.TOML.parse(readFileSync(configPath, "utf8")) as {
      hooks?: {
        state?: Record<string, { enabled?: boolean; trusted_hash?: string }>;
      };
    };
    if (totalCount === 0) {
      return { checked: true, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
    }
    const stateMap = parsedConfig.hooks?.state ?? {};
    let trustedCount = 0;
    for (const [key, state] of Object.entries(stateMap)) {
      if (
        (key.startsWith(`${resolvedHooksPath}:`) ||
          key.startsWith(`file:${resolvedHooksPath}:`) ||
          key.startsWith(`${hooksPath}:`) ||
          key.startsWith(`file:${hooksPath}:`)) &&
        state?.enabled !== false &&
        typeof state?.trusted_hash === "string" &&
        state.trusted_hash.length > 0
      ) {
        trustedCount++;
      }
    }
    return { checked: true, trustedCount, totalCount, hooksPath: resolvedHooksPath };
  } catch {
    return { checked: false, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
  }
}

const hooksTrustHint =
  "If you just initialized this workbench in an existing Codex session, that session cannot discover the new .codex/hooks.json. Exit and run codex resume -C <dir> <session_id>, or open a new Codex session in the workbench directory. Then review and trust the hooks via /hooks (or Codex Desktop Settings → Hooks) to activate guard & ledger hooks.";

/** Add the recovery hint only when the trust check reports untrusted handlers. */
export function diagnoseCodexHooksTrust(workbenchRoot: string) {
  const trust = checkCodexHooksTrust(workbenchRoot);
  return trust.checked && trust.trustedCount < trust.totalCount
    ? { ...trust, hint: hooksTrustHint }
    : { ...trust, hint: undefined };
}
