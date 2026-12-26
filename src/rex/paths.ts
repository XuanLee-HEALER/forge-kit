import { existsSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { findWorkbenchRoot } from "../workbench/config";

function directoryPath(value: unknown, allowUri: boolean): string | null {
  if (typeof value !== "string" || value.includes("\0")) return null;
  let path = value;
  if (allowUri && value.startsWith("file://")) {
    const match = /^file:\/\/([^/]*)(\/[^?#]*)$/.exec(value);
    if (!match || /[?#]/.test(value)) return null;
    const host = match[1].toLowerCase();
    if (host !== "" && host !== "localhost" && host !== hostname().toLowerCase()) return null;
    try {
      path = decodeURIComponent(match[2]);
    } catch {
      return null;
    }
  }
  if (!path.startsWith("/") || path.includes("\0")) return null;
  try {
    const cwd = realpathSync.native(path);
    return statSync(cwd).isDirectory() ? cwd : null;
  } catch {
    return null;
  }
}

/** Resolve an existing local directory with an explicit workbench marker, without implicit fallback. */
export function localWorkbenchDirectory(
  value: unknown,
  allowUri = false,
): { cwd: string; root: string } | null {
  const cwd = directoryPath(value, allowUri);
  if (!cwd) return null;
  try {
    const root = findWorkbenchRoot(cwd, true);
    if (!["workbench.yaml", "kit-lock.json"].some((file) => existsSync(join(root, ".workbench", file))))
      return null;
    return { cwd, root };
  } catch {
    return null;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Require all provided terminal directories to agree; only a missing pwd may use foreground.cwd. */
export function pwdPath(pwd: Record<string, unknown>, process: Record<string, unknown>): string {
  const directories = [pwd.cwd, pwd.pwd, pwd.path]
    .filter((value) => value !== undefined)
    .map((value) => localWorkbenchDirectory(value, true));
  const foreground = object(process.foreground);
  if (foreground?.cwd !== undefined) directories.push(localWorkbenchDirectory(foreground.cwd));
  const first = directories[0];
  if (
    !first ||
    directories.some((directory) => directory?.cwd !== first.cwd || directory.root !== first.root)
  )
    throw new Error("Unknown Rex terminal directory");
  return first.cwd;
}
