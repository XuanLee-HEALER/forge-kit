import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isPathWithin } from "../../shared/fs-safe";

/**
 * Record lookup dependencies before dot-dot can discard them. Cleanup can still select safe
 * children of directory dependencies and must retain every symlink in the lookup.
 */
export function protectReportLookup(raw: string, dir: string, entries: Set<string>, containers: Set<string>) {
  const absolute = isAbsolute(raw) ? raw : `${process.cwd()}/${raw}`;
  const parts = absolute.split("/").reverse();
  let parent = "/";
  let links = 0;
  while (parts.length) {
    const part = parts.pop();
    if (!part || part === ".") continue;
    if (part === "..") {
      parent = dirname(parent);
      continue;
    }
    const entry = join(parent, part);
    const stat = lstatSync(entry);
    if (stat.isSymbolicLink()) {
      // Bound expansion if a resolved path changes into a symlink cycle during lookup.
      if (++links > 40) throw new Error("Registered evidence path changed");
      if (isPathWithin(dir, entry)) entries.add(entry);
      const target = readlinkSync(entry);
      if (isAbsolute(target)) parent = "/";
      parts.push(...target.split("/").reverse());
    } else if (stat.isDirectory()) {
      parent = realpathSync.native(entry);
      if (isPathWithin(dir, parent)) containers.add(parent);
    }
  }
}
