import type { ShipPolicy } from "../workbench/config";
import type { TaskRepoRecord } from "../ledger/base/types";
import { git } from "../git/prospective-merge";
import { matchesGlob } from "../shared/path";

export function diffScope(
  dir: string,
  row: Pick<TaskRepoRecord, "repo" | "base_sha">,
  head: string,
  allowed: boolean,
  paths: string[],
  policy: ShipPolicy,
  files: Set<string>,
  env?: Record<string, string | undefined>,
) {
  const range = row.base_sha + ".." + head;
  const common = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "-z"];
  const renameDiff = [...common, "--no-renames", "-M", "-l0"];
  const tokens = git(dir, [...renameDiff, "--raw", "--no-abbrev", range, "--"], env).split("\0");
  for (let i = 0; i < tokens.length - 1; ) {
    const header = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([ADMT]|R\d+)$/.exec(tokens[i++]);
    if (!header) throw new Error("Unsupported Git diff record");
    if (header[1] === "160000" || header[2] === "160000")
      throw new Error("Submodule changes require manual delivery");
    for (let n = header[3].startsWith("R") ? 2 : 1; n > 0; n--) {
      const path = tokens[i++];
      if (!path || path.includes("\ufffd") || path.includes("\\")) throw new Error("Invalid Git path");
      if (policy.forbidden_paths.some((g) => matchesGlob(path.toLowerCase(), g.toLowerCase())))
        throw new Error("Forbidden path: " + path);
      if (!allowed || !paths.some((g) => matchesGlob(path, g, true)))
        throw new Error("Change outside allowed scope: " + row.repo + "/" + path);
      files.add(JSON.stringify([row.repo, path]));
    }
  }
  let lines = 0;
  const stats = git(dir, [...renameDiff, "--numstat", range, "--"], env).split("\0");
  for (let i = 0; i < stats.length - 1; i++) {
    const entry = stats[i];
    const m = /^(\d+)\t(\d+)\t/.exec(entry);
    if (!m) throw new Error("Binary or unreadable diff in " + row.repo);
    // With -z, a rename's count header has an empty path followed by two NUL-terminated names.
    if (entry === m[0]) {
      if (!stats[i + 1] || !stats[i + 2]) throw new Error("Incomplete rename in " + row.repo);
      i += 2;
    }
    lines += Number(m[1]) + Number(m[2]);
  }
  return lines;
}
