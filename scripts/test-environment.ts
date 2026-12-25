import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Shadow any installed Rex CLI without starting or contacting the application. */
export function mockUnavailableRex(bin: string) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "rex"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
}

/** All account paths and session variables changed when entering a test account. */
export function accountEnvironmentKeys(env: NodeJS.ProcessEnv) {
  return new Set([
    ...Object.keys(env).filter((key) => key.startsWith("REX_") || key.startsWith("XDG_")),
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "CODEX_HOME",
    "CODEX_SESSION_ID",
    "CODEX_THREAD_ID",
    "FORGE_CODEX_HOME",
    "FORGE_CODEX_SESSIONS_DIR",
    "FORGE_SESSION_ID",
    "FORGE_UI_REGISTRY",
    "FORGE_WORKBENCH_ROOT",
    "FORGE_MODELS_TOML",
    "FORGE_KIT_ROOT",
  ]);
}

/** Remove host account and Rex context while keeping the test's toolchain and fixture variables. */
export function isolateAccount(env: NodeJS.ProcessEnv, home: string) {
  for (const key of accountEnvironmentKeys(env)) delete env[key];
  env.HOME = home;
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_DATA_HOME = join(home, ".local", "share");
  env.XDG_CACHE_HOME = join(home, ".cache");
  env.XDG_STATE_HOME = join(home, ".local", "state");
}
