import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Compare normalized paths, including any available physical alias. */
function pathForms(path: string): string[] {
  const lexical = resolve(path);
  try {
    return [lexical, realpathSync(lexical)];
  } catch {
    return [lexical];
  }
}

function relativeWithin(parent: string, child: string): string | null {
  const tail = relative(parent, child);
  return tail === ".." || tail.startsWith(`..${sep}`) || isAbsolute(tail) ? null : tail;
}

/** Exclude system temporary trees, even when the user approaches them via an alias. */
function temporaryWorkbench(root: string, originalRoot: string): boolean {
  const temporary = [tmpdir(), "/tmp", "/private/tmp"].flatMap(pathForms);
  const sharded = ["/var/folders", "/private/var/folders"].flatMap(pathForms);
  return [root, originalRoot].flatMap(pathForms).some((candidate) => {
    if (temporary.some((parent) => relativeWithin(parent, candidate) !== null)) return true;
    return sharded.some((parent) => relativeWithin(parent, candidate)?.split(sep).includes("T"));
  });
}

/** Gate automatic registration before resolving or opening any user-state path. */
export function autoRegisterWorkbench(root: string, enabled = true, originalRoot = root): void {
  const env = process.env;
  if (!enabled || env.FORGE_UI_DISABLE_REGISTRY === "1") return;
  const testEntry = /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/.test(process.argv[1] ?? "");
  if (!env.FORGE_UI_REGISTRY && (env.CI || env.BUN_ENV === "test" || env.NODE_ENV === "test" || testEntry))
    return;
  try {
    if (!env.FORGE_UI_REGISTRY && temporaryWorkbench(root, originalRoot)) return;
    const { registerInstance, registryPath } = require("./registry") as typeof import("./registry");
    registerInstance(registryPath(), root);
  } catch {
    console.error(
      "Warning: could not register the workbench for Forge UI. Check the registry or run forge ui register.",
    );
  }
}
