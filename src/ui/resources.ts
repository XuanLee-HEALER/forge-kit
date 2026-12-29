import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { realpathWithin } from "../shared/fs-safe";
import { localPath, readRequired } from "../shared/local-files";
import { findWorkbenchRoot } from "../workbench/config";
import { uiPort } from "../instance-registry/registry";

export interface UiResources {
  root: string;
  entry: string;
  version: string;
}

/** Parse a loopback port without coercing alternate number formats. */
export function parseUiPort(value = String(uiPort)): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid Forge UI port. Use a decimal integer from 1 to 65535.");
  return port;
}

function kitFile(root: string, name: string): string {
  try {
    const file = realpathWithin(root, join(root, name), { includeRoot: false });
    if (file && statSync(file).isFile()) return file;
  } catch {
    // Unreadable or missing release resource.
  }
  throw new Error("Unavailable Forge UI release resource.");
}

function lockedKit(cwd: string): string | undefined {
  try {
    const workbench = findWorkbenchRoot(cwd, true);
    const lock = JSON.parse(readRequired(localPath(workbench, ".workbench/kit-lock.json")).toString());
    return typeof lock?.kit_root === "string" ? lock.kit_root : undefined;
  } catch {
    return undefined;
  }
}

/** Find a release with the appropriate executable, requiring built frontend assets for installation. */
export function resolveUiResources({
  cwd = process.cwd(),
  install = false,
  env = process.env,
}: {
  cwd?: string;
  install?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): UiResources {
  const location = resolve(import.meta.dir, import.meta.file === "resources.ts" ? "../.." : "..");
  // A managed .workbench/bin/cli.js belongs to its installing workspace even when invoked elsewhere.
  const managed = basename(location) === ".workbench" && basename(import.meta.dir) === "bin";
  const release = managed ? lockedKit(dirname(location)) : location;
  for (const candidate of [env.FORGE_KIT_ROOT, release, managed ? undefined : lockedKit(cwd)]) {
    if (!candidate) continue;
    try {
      const root = realpathSync(candidate);
      const manifest = Bun.TOML.parse(readFileSync(kitFile(root, "kit.toml"), "utf8"));
      const version = (manifest as { kit?: { version?: unknown } }).kit?.version;
      if (typeof version !== "string" || !version.trim()) continue;
      let entry: string;
      try {
        entry = kitFile(root, "dist/ui-server.js");
      } catch (error) {
        if (install) throw error;
        entry = kitFile(root, "src/ui/http/server.ts");
      }
      if (install) {
        for (const file of ["index.html", "app.js", "app.css"]) kitFile(root, "dist/ui/" + file);
      }
      return { root, entry, version };
    } catch {
      // Try the next release location.
    }
  }
  throw new Error(
    "Forge UI resources are unavailable. Build the kit with bun run build or correct FORGE_KIT_ROOT.",
  );
}
