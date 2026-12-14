import { join, resolve } from "node:path";
import { parseYamlFile } from "./config";

/** Use GH_HOST, then the configured hosts file, with github.com as the default. */
export function resolveGhDefaultHost(effective: (key: string) => string, cwd = process.cwd()): string {
  const host = effective("GH_HOST");
  if (host) return host.toLowerCase();
  const home = effective("HOME");
  const configHome = effective("XDG_CONFIG_HOME") || (home && join(home, ".config"));
  const configDir = effective("GH_CONFIG_DIR") || (configHome && join(configHome, "gh"));
  if (configDir) {
    const config = parseYamlFile<Record<string, unknown>>(resolve(cwd, configDir, "hosts.yml"));
    const hosts = Object.keys(config ?? {}).map((key) => key.toLowerCase());
    if (hosts.length === 1) return hosts[0];
  }
  return "github.com";
}

const HOSTLESS_GH_REPO = /^[^/@:]+\/[^/]+$/;

/** Add the effective host only to a hostless owner/repo spec. */
export function qualifyGhRepoSpec(spec: string, effective: (key: string) => string, cwd: string): string {
  return HOSTLESS_GH_REPO.test(spec) ? `${resolveGhDefaultHost(effective, cwd)}/${spec}` : spec;
}
