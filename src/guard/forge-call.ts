import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { interpreterScript } from "../command-analysis/action-program";
import { canonicalizeMaybePath } from "../shared/path";
import type { ShellInvocation } from "../command-analysis/shell-ast";

/** Identify installed and project Forge entry points invoked directly or through a literal interpreter. */
export function forgeCallArgs(root: string, call: ShellInvocation): string[] | null {
  const {
    prefix: { bin, args },
    cwds,
  } = call;
  if (!bin) return null;
  if (bin === "forge") return args[0] === "--" ? args.slice(1) : args;
  const entry = interpreterScript([bin, ...args]);
  if (!entry) return null;
  const canonicalRoot = canonicalizeMaybePath(root);
  const paths = new Set([resolve(canonicalRoot, ".workbench/bin/cli.js")]);
  if (process.argv[1]) paths.add(canonicalizeMaybePath(process.argv[1]));
  for (const cwd of cwds) {
    const script = canonicalizeMaybePath(resolve(cwd ?? canonicalRoot, entry));
    const suffix = /\/(?:src\/bin\/cli\.ts|dist\/cli\.js)$/.exec(script);
    if (
      paths.has(script) ||
      script === resolve(canonicalRoot, ".workbench/bin/forge") ||
      (suffix &&
        existsSync(resolve(script.slice(0, suffix.index), "kit.toml")) &&
        existsSync(resolve(script.slice(0, suffix.index), "bin/forge")))
    ) {
      const offset = args.indexOf(entry) + 1;
      return args[offset] === "--" ? args.slice(offset + 1) : args.slice(offset);
    }
  }
  return null;
}
