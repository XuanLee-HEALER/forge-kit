import { lstatSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../shared/hash";
import { missingPath } from "../projections/ledger-reader";

export type Anchor = [path: string, version: string];

/** Fixed metadata checks use only lstat and never read or enumerate a Git tree. */
export function anchor(path: string): Anchor {
  try {
    const stat = lstatSync(path, { bigint: true });
    return [path, [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")];
  } catch (error) {
    if (missingPath(error)) return [path, "missing"];
    // An inaccessible input remains diagnosable and its recovery changes the version.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "ELOOP") return [path, code];
    throw error;
  }
}

export function fixedAnchors(root: string): string[] {
  return [
    join(root, ".workbench", "workbench.yaml"),
    join(root, ".workbench", "kit-lock.json"),
    join(root, ".codex", "hooks.json"),
  ];
}

export function anchorVersion(paths: Iterable<string>): string {
  return sha256Hex(JSON.stringify([...paths].sort().map(anchor)));
}

export function anchorsStable(anchors: Anchor[]): boolean {
  return anchors.every(([path, version]) => anchor(path)[1] === version);
}
