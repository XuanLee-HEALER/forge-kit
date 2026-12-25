import { beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountEnvironmentKeys, isolateAccount } from "../../scripts/test-environment";

export function isolateHome() {
  let dir: string;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-home-")));
    saved = {};
    for (const key of new Set([
      ...accountEnvironmentKeys(process.env),
      "GH_CONFIG_DIR",
      "GH_HOST",
      "GH_REPO",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
    ])) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    isolateAccount(process.env, dir);
    process.env.GH_CONFIG_DIR = join(dir, "gh");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    mkdirSync(process.env.GH_CONFIG_DIR);
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
}
