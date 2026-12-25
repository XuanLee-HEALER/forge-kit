import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const releaseVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** Read both release manifests and reject malformed, absent, or mismatched versions. */
export function checkVersion(root = resolve(import.meta.dir, "..")): string {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const kit = Bun.TOML.parse(readFileSync(join(root, "kit.toml"), "utf8")) as {
    kit?: { version?: unknown };
  };
  const packageVersion: unknown = pkg?.version;
  const kitVersion = kit.kit?.version;

  if (typeof packageVersion !== "string" || !releaseVersion.test(packageVersion))
    throw new Error("package.json version must be a release version (major.minor.patch)");
  if (typeof kitVersion !== "string" || !releaseVersion.test(kitVersion))
    throw new Error("kit.toml [kit].version must be a release version (major.minor.patch)");
  if (packageVersion !== kitVersion)
    throw new Error(`Version mismatch: package.json=${packageVersion}, kit.toml=${kitVersion}`);
  return packageVersion;
}

if (import.meta.main) {
  try {
    console.log(checkVersion());
  } catch (error) {
    console.error("Version check failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
