import { type BigIntStats, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { incompleteRead, observePath } from "../shared/read-observer";
import { unavailable } from "./read-inputs";

const roots = ["/etc", "/usr/local/etc", "/opt/homebrew/etc"];

/** The finite host configuration candidates recognized by the offline Git policy. */
export function systemInputPaths(name: "gitconfig" | "gitattributes"): string[] {
  return roots.map((root) => join(root, name));
}

function stat(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function identity(value: BigIntStats | undefined) {
  return value && [value.dev, value.ino, value.mode].join(":");
}

/** Verify only fixed host inputs, accepting Darwin's direct /etc alias and no other symlinks. */
export function systemInputBinding(path: string): { physical: string; version: string } {
  const diagnostic = "A Git system input could not be safely resolved.";
  try {
    const root = dirname(path);
    if (!roots.includes(root) || !["gitconfig", "gitattributes"].some((name) => join(root, name) === path))
      return unavailable(diagnostic);
    let physical = path;
    const versions: unknown[] = [];
    if (root === "/etc" && process.platform === "darwin") {
      const alias = stat(root);
      if (alias?.isSymbolicLink()) {
        const target = readlinkSync(root);
        if (!["private/etc", "/private/etc"].includes(target) || realpathSync.native(root) !== "/private/etc")
          return unavailable(diagnostic);
        physical = "/private" + path;
        versions.push([identity(alias), String(alias.ctimeNs), String(alias.mtimeNs), target]);
        observePath(root);
      }
    }
    const parents: string[] = [];
    for (let parent = dirname(physical); parent !== "/"; parent = dirname(parent)) parents.unshift(parent);
    for (const parent of parents) {
      const entry = stat(parent);
      if (entry && (!entry.isDirectory() || realpathSync.native(parent) !== parent))
        return unavailable(diagnostic);
      versions.push([parent, identity(entry)]);
      observePath(parent);
    }
    const leaf = stat(physical);
    if (
      leaf &&
      (!leaf.isFile() || realpathSync.native(physical) !== physical || realpathSync.native(path) !== physical)
    )
      return unavailable(diagnostic);
    if (identity(stat(path)) !== identity(leaf)) return unavailable(diagnostic);
    observePath(path);
    return { physical, version: JSON.stringify(versions) };
  } catch {
    incompleteRead();
    return unavailable(diagnostic);
  }
}
