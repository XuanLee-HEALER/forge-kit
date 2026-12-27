import { basename, dirname, isAbsolute, join } from "node:path";
import { inspectShell, type ShellInvocation } from "../command-analysis/shell-ast";
import { unwrapShellPrefix } from "../command-analysis/shell-command";
import { expandStaticHomePath } from "../command-analysis/shell-words";
import { extractGitSubcommand, resolveGitDirFlags } from "../git/git-cmd";
import { isPathWithin } from "../shared/fs-safe";
import { canonicalizeOsPath } from "../shared/path";

// NUL cannot appear in a parsed shell word; keep unresolved home paths distinct from literals.
const unknownHome = "\0";

const denial =
  "运行目录保护：禁止在 .workbench/runs/ 内创建 Git 检出或工作树，请使用 /tmp 或 forge verify --isolated，仅将日志、报告拷回任务运行目录。";

const cloneValues = [
  "jobs",
  "template",
  "reference",
  "reference-if-able",
  "origin",
  "branch",
  "revision",
  "upload-pack",
  "depth",
  "shallow-since",
  "shallow-exclude",
  "separate-git-dir",
  "ref-format",
  "config",
  "server-option",
  "filter",
  "bundle-uri",
];
const cloneFlags = [
  "verbose",
  "quiet",
  "progress",
  "reject-shallow",
  "checkout",
  "bare",
  "mirror",
  "local",
  "hardlinks",
  "shared",
  "recurse-submodules",
  "recursive",
  "dissociate",
  "single-branch",
  "tags",
  "shallow-submodules",
  "ipv4",
  "ipv6",
  "also-filter-submodules",
  "remote-submodules",
  "sparse",
];
const worktreeValues = ["reason"];
const worktreeFlags = [
  "force",
  "orphan",
  "detach",
  "checkout",
  "lock",
  "quiet",
  "track",
  "guess-remote",
  "relative-paths",
];

/** Git accepts exact long option names and unambiguous abbreviations. */
function optionName(name: string, names: string[]): string | undefined {
  if (names.includes(name)) return name;
  const candidates = names.filter((option) => option.startsWith(name));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** Derive clone's implicit directory from its source, including local .git and bare names. */
function defaultCloneDestination(source: string, bare: boolean): string {
  // Git skips the URL scheme and user credentials when determining a humanish name.
  const scheme = source.indexOf("://");
  let name = scheme >= 0 ? source.slice(scheme + 3) : source;
  if (scheme >= 0) name = name.replace(/^[^/]*@/, "");
  name = name
    .replace(/[\s/]+$/, "")
    .replace(/\/\.git$/, "")
    .replace(/[\s/]+$/, "");
  // For URLs with no path, a numeric final colon component is a port.
  if (!name.includes("/")) name = name.replace(/:\d+$/, "");
  name = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf(":")) + 1);
  if (name.includes(unknownHome)) return "";
  name = name
    .replace(/(?:\.git|\.bundle)$/, "")
    .replace(/[\x00-\x20]+/g, " ")
    .trim();
  return name ? name + (bare ? ".git" : "") : "";
}

/** Consume options according to their argument arity; only positional creation paths are inspected. */
function creationPaths(args: string[], clone: boolean): string[] {
  const values = clone ? cloneValues : worktreeValues;
  const names = [...values, ...(clone ? cloneFlags : worktreeFlags)];
  const shortValues = clone ? "jobuc" : "bB";
  const shortFlags = clone ? "vqnls46" : "fdq";
  const operands: string[] = [];
  let separator = false;
  let bare = false;
  let mirror = false;
  let separateGitDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (separator || !arg.startsWith("-") || arg === "-") {
      operands.push(arg);
    } else if (arg === "--") {
      separator = true;
    } else if (arg === "-h" || arg === "--help") {
      return [];
    } else if (arg.startsWith("--")) {
      const equal = arg.indexOf("=");
      const spelling = equal < 0 ? arg.slice(2) : arg.slice(2, equal);
      const negate = spelling.startsWith("no-");
      const name = optionName(negate ? spelling.slice(3) : spelling, names);
      if (!name) continue;
      const value =
        !negate && values.includes(name) ? (equal < 0 ? args[++i] : arg.slice(equal + 1)) : undefined;
      if (name === "bare") bare = !negate;
      if (name === "mirror") mirror = !negate;
      if (name === "separate-git-dir") separateGitDir = value;
    } else {
      for (let j = 1; j < arg.length; j++) {
        if (shortValues.includes(arg[j])) {
          if (j === arg.length - 1) i++;
          break;
        }
        if (!shortFlags.includes(arg[j])) break;
      }
    }
  }
  if (!operands.length) return [];
  if (!clone) return [operands[0]];
  const destination = operands[1] ?? defaultCloneDestination(operands[0], bare || mirror);
  return [destination, separateGitDir].filter((path): path is string => !!path);
}

/** Keep raw dot-dot components until the longest existing prefix has been resolved physically. */
function physicalDestination(cwd: string, rawPath: string): string {
  let path = isAbsolute(rawPath) ? rawPath : `${cwd}/${rawPath}`;
  const tail: string[] = [];
  for (;;) {
    const physical = canonicalizeOsPath("/", path);
    if (physical !== null) return join(physical, ...tail);
    const parent = dirname(path);
    if (parent === path) return join(path, ...tail);
    tail.unshift(basename(path));
    path = parent;
  }
}

/** A preceding shell command may create a directory before Git changes into it. */
function creationDirectory(cwd: string | null, flags: string[]): string | null {
  const physical = flags.some((flag) => flag.includes(unknownHome))
    ? null
    : resolveGitDirFlags(cwd, flags, true);
  if (physical !== null) return physical;
  let dir = cwd;
  for (const flag of flags) {
    if (flag.includes(unknownHome)) dir = null;
    else if (flag && (dir !== null || isAbsolute(flag))) dir = physicalDestination(dir ?? "/", flag);
  }
  return dir;
}

/** Deny direct Git creation targets inside the workbench's runs directory in every Guard mode. */
export function checkRunsCheckout(
  workbenchRoot: string,
  calls: ShellInvocation[],
  text: string,
  cwd: string,
): string | null {
  // Keep the ordinary Guard's unknown directory semantics for all other policies.
  if (
    calls.some((call) => {
      if (call.prefix.bin !== "git") return false;
      const git = extractGitSubcommand(["git", ...call.prefix.args]);
      return git?.subcmd === "clone" || (git?.subcmd === "worktree" && git.subArgs[0] === "add");
    }) &&
    calls.some((call) => call.words.some((word) => word.staticHomePath))
  ) {
    try {
      calls = inspectShell(text, cwd, true);
    } catch {
      return "安全守卫（fail-closed）：shell 语法或命令解析失败，请检查引号并使用明确的静态命令和字面路径。";
    }
  }
  const runs = physicalDestination(workbenchRoot, ".workbench/runs");
  for (const call of calls) {
    if (call.prefix.bin !== "git") continue;
    const { words, cwds, staticHomeDirectory } = call;
    // Only expand words marked by the shell parser, retaining quoted and escaped literal tildes.
    const hasHomePath = words.some((word) => word.staticHomePath);
    const prefix = hasHomePath
      ? unwrapShellPrefix(words.map((word) => expandStaticHomePath(word, staticHomeDirectory ?? unknownHome)))
      : call.prefix;
    const git = extractGitSubcommand(["git", ...prefix.args]);
    if (!git || git.globalHelpIndex !== undefined) continue;
    const clone = git.subcmd === "clone";
    if (!clone && (git.subcmd !== "worktree" || git.subArgs[0] !== "add")) continue;
    const paths = creationPaths(clone ? git.subArgs : git.subArgs.slice(1), clone);
    for (const cwd of cwds) {
      const dir = creationDirectory(cwd, [...prefix.dirs, ...git.gitDirFlags]);
      for (const path of paths) {
        if (
          !path.includes(unknownHome) &&
          (dir || isAbsolute(path)) &&
          isPathWithin(runs, physicalDestination(dir ?? "/", path))
        )
          return denial;
      }
    }
  }
  return null;
}
