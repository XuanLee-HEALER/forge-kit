import { delimiter, isAbsolute, sep } from "node:path";
import { pinnedTreeFiles } from "../ledger/spec/locked-tests";
import { realpathSync, resolveProgram } from "../shared/read-observer";

/** Return the ordered search entries when command resolution may depend on the action cwd. */
export function preparePathWithRelativeEntries() {
  const search = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return search.every(isAbsolute) ? undefined : search;
}

/**
 * Resolve a bare program for a projected action without consulting the original
 * worktree's relative PATH entries. Absolute entries still use the host lookup.
 */
export function isolatedPrepareProgram(program: string, cwd: string, checkout: string, head: string) {
  const search = preparePathWithRelativeEntries();
  if (!search) return undefined;

  for (const entry of search) {
    if (isAbsolute(entry)) {
      const executable = resolveProgram(program, { PATH: entry });
      if (executable)
        return { target: "host", path: executable, resolved: realpathSync(executable) } as const;
      continue;
    }
    const parts: string[] = [];
    const prefixes: string[] = [];
    for (const part of [cwd, entry, program].join(sep).split(sep)) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.pop())
          throw new Error("Cannot attest verification program through PATH outside the checkout: " + program);
      } else {
        parts.push(part);
        prefixes.push(parts.join(sep));
      }
    }
    const files = pinnedTreeFiles(checkout, head, prefixes);
    const symlink = prefixes.find((prefix) => files.get(prefix)?.mode === "120000");
    if (symlink) throw new Error("Cannot attest verification program through a symlink in PATH: " + symlink);
    const path = parts.join(sep);
    const file = files.get(path);
    if (file?.mode === "100755") return { target: "checkout", path, oid: file.oid, mode: file.mode } as const;
  }
  throw new Error("Verification program is not executable: " + program);
}
