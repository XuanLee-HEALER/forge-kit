import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** Shadow any installed Rex CLI without starting or contacting the application. */
export function mockUnavailableRex(bin: string) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "rex"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
}

/** Resolve offline dependencies and documentation tools before switching account homes. */
export function preserveTestDependencies(env: NodeJS.ProcessEnv, bin: string, useArchive: boolean) {
  const home = env.HOME || homedir();
  if (!useArchive && !env.BUN_INSTALL_CACHE_DIR)
    env.BUN_INSTALL_CACHE_DIR = join(home, ".bun", "install", "cache");

  const search = [env.PATH, env.CARGO_HOME && join(env.CARGO_HOME, "bin"), join(home, ".cargo", "bin")];
  for (const name of ["mdbook", "mdbook-mermaid"]) {
    const tool = Bun.which(name, { PATH: search.filter(Boolean).join(delimiter) });
    if (tool) symlinkSync(tool, join(bin, name));
  }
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
