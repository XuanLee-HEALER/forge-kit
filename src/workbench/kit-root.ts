import { existsSync, realpathSync, readFileSync } from "../shared/read-observer";
import { join, resolve } from "node:path";

/**
 * Find the canonical release directory using a valid environment override, the current source
 * or bundle location, then the installed lock. Throw if the release source cannot be located.
 */
export function findKitRoot(): string {
  const fromEnv = process.env.FORGE_KIT_ROOT;
  if (fromEnv && existsSync(join(fromEnv, "kit.toml"))) {
    return realpathSync(fromEnv);
  }
  // Source lives in src/workbench. Bun bundles use the entry file location.
  const candidate = resolve(import.meta.dir, import.meta.file === "kit-root.ts" ? "../.." : "..");
  if (existsSync(join(candidate, "kit.toml"))) {
    return realpathSync(candidate);
  }
  const lockPath = join(candidate, "kit-lock.json");
  if (existsSync(lockPath)) {
    const { kit_root } = JSON.parse(readFileSync(lockPath, "utf8")) as { kit_root?: string };
    if (kit_root && existsSync(join(kit_root, "kit.toml"))) return realpathSync(kit_root);
    throw new Error(
      "Forge release source unavailable; run ./bin/forge from the desired release directory for init or sync",
    );
  }
  throw new Error("Cannot locate forge-kit root (missing kit.toml)");
}
