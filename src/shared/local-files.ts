import { lstatSync, readExecutableSync, readFileSync, statSync } from "./read-observer";
import { isAbsolute, join, normalize } from "node:path";

export function relativePath(rel: string): string {
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes("..") || rel.includes("\0"))
    throw new Error(`Expected a relative path: ${rel}`);
  return normalize(rel);
}

export function localPath(root: string, rel: string): string {
  relativePath(rel);
  let path = root;
  for (const segment of rel.split("/").filter((s) => s && s !== ".")) {
    path = join(path, segment);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Symlink in managed path: ${path}`);
  }
  return path;
}

/** Read a required regular file, preserving its full bytes for the caller's digest. */
export function readRequired(file: string, kind: "content" | "executable" = "content"): Buffer {
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st) throw new Error(`Missing file ${file}; restore it and retry`);
  if (!st.isFile() || !(st.mode & 0o444))
    throw new Error(`Unreadable file ${file}; check type and permissions`);
  return kind === "executable" ? readExecutableSync(file) : readFileSync(file);
}
