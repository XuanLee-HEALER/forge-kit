import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Report trust of installed hooks using Codex state; unavailable or unreadable settings remain unchecked. */
export function checkCodexHooksTrust(
  workbenchRoot: string,
  codexHome?: string,
): { checked: boolean; trustedCount: number; totalCount: number; hooksPath: string } {
  const hooksPath = join(workbenchRoot, ".codex", "hooks.json");
  const resolvedHooksPath = existsSync(hooksPath) ? realpathSync(hooksPath) : hooksPath;
  const homeDir = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const configPath = join(homeDir, "config.toml");

  if (!existsSync(resolvedHooksPath) || !existsSync(configPath)) {
    return { checked: false, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
  }

  try {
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
    if (totalCount === 0) {
      return { checked: true, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
    }

    const parsedConfig = Bun.TOML.parse(readFileSync(configPath, "utf8")) as {
      hooks?: {
        state?: Record<string, { enabled?: boolean; trusted_hash?: string }>;
      };
    };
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
