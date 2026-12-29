import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export function matchesGlob(
  filePath: string,
  glob: string,
  rootRelative = false,
  options?: { matchNewlines?: boolean; posixPath?: boolean },
): boolean {
  const normalized = options?.posixPath ? filePath : filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const base = normalized.split("/").pop() ?? normalized;
  const normGlob = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const target = rootRelative || normGlob.includes("/") ? normalized : base;
  let re = "^";
  let i = 0;
  while (i < normGlob.length) {
    const ch = normGlob[i];
    if (ch === "*") {
      if (normGlob[i + 1] === "*") {
        if (normGlob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }
    re += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    i += 1;
  }
  // A POSIX pathname may end in a line terminator. Only its literal end can finish a match.
  re += options?.posixPath ? "(?![\\s\\S])" : "$";
  return new RegExp(re, options?.matchNewlines ? "s" : "").test(target);
}

/** Translate Darwin's system-owned /tmp and /var aliases on an already resolved path. */
export function darwinSystemDirectoryAlias(path: string): string {
  return process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/.test(path) ? "/private" + path : path;
}

export function canonicalizeMaybePath(p: string): string {
  const abs = resolve(p);
  let cur = abs;
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
  }
  try {
    const real = realpathSync(cur);
    return tail.length > 0 ? join(real, ...tail) : real;
  } catch {
    return abs;
  }
}

/**
 * Resolve `rawPath` relative to `cwd` preserving `..` segments across symlinks
 * (using POSIX `realpath(3)` via `realpathSync.native` without lexical `path.resolve` collapse).
 */
export function canonicalizeOsPath(cwd: string, rawPath: string): string | null {
  const joined = isAbsolute(rawPath) ? rawPath : `${cwd.replace(/\/+$/, "")}/${rawPath}`;
  try {
    return realpathSync.native(joined);
  } catch {
    return null;
  }
}

export { sha256File } from "./hash";
