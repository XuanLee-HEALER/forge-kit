import { basename, dirname, isAbsolute, resolve } from "node:path";
import { readlinkSync, realpathSync, statSync } from "node:fs";
import { RedirOperator as Redir } from "sh-syntax/sync";
import { extractGitSubcommand, resolveGitDirFlags } from "../git/git-cmd";
import { copyDestination, tarCreateDestination } from "../command-analysis/shell-command";
import { isFileOutput } from "../command-analysis/shell-segments";
import { inspectShell, type ShellInvocation } from "../command-analysis/shell-ast";
import {
  extractShellCommand,
  extractToolWorkdir,
  extractTouchedFilePaths,
  type CodexHookInput,
} from "../hook-protocol/hook-io";
import { canonicalizeMaybePath, canonicalizeOsPath } from "../shared/path";
import { sqlClientInput } from "../command-analysis/sql-client";

/** Only fixed, non-input diagnostic text may cross the hook boundary. */
export class TargetResolutionError extends Error {
  constructor(
    reason:
      | "写入目标存在动态展开"
      | "相对路径缺少确定的工作目录"
      | "符号链接循环或层级过深"
      | "无法确定写入目标"
      | "无法确定 SQLite 数据库文件"
      | "无法确定内联解释器代码",
  ) {
    super(reason);
  }
}

/** Extract edited files and the backup suffix, if any, using the editor's option grammar. */
function inPlaceEdit(bin: "sed" | "gsed" | "perl", args: string[]) {
  const files: string[] = [];
  const bsd =
    bin === "sed" &&
    process.platform === "darwin" &&
    !args.some((arg) => /^--(?:in-place|follow-symlinks)(?:=|$)/.test(arg));
  let backup: { suffix: string; parameter: string } | undefined;
  let explicitScript = false;
  let followSymlinks = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      files.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      files.push(arg);
      if (bin === "perl" || bsd) {
        files.push(...args.slice(i + 1));
        break;
      }
      continue;
    }
    if (bin !== "perl" && /^--(?:in-place|expression|file|follow-symlinks)(?:=|$)/.test(arg)) {
      if (/^--in-place(?:=|$)/.test(arg)) {
        backup = {
          suffix: arg.startsWith("--in-place=") ? arg.slice("--in-place=".length) : "",
          parameter: arg,
        };
      } else if (arg === "--follow-symlinks") followSymlinks = true;
      else {
        explicitScript = true;
        if (!arg.includes("=")) i++;
      }
      continue;
    }
    if (arg.startsWith("--")) continue;
    for (let j = 1; j < arg.length; j++) {
      const option = arg[j];
      if (option === "i" || (bsd && option === "I")) {
        const attached = arg.slice(j + 1);
        if (bin !== "perl" && !attached && (bsd || args[i + 1] === "")) {
          const suffix = args[++i] ?? "";
          backup = { suffix, parameter: suffix };
        } else backup = { suffix: attached, parameter: arg };
        break;
      }
      if (bin !== "perl" ? /[ef]/.test(option) : /[eEIMmF]/.test(option)) {
        if (bin !== "perl" || /[eE]/.test(option)) explicitScript = true;
        if (j === arg.length - 1) i++;
        break;
      }
      // Optional operands for these Perl options are attached to the flag.
      if (bin === "perl" && /[0CDlVx]/.test(option)) break;
    }
  }
  if (!backup) return null;
  const { suffix, parameter } = backup;
  const backupName = (name: string) =>
    !suffix ? undefined : !bsd && suffix.includes("*") ? suffix.replaceAll("*", () => name) : name + suffix;
  const operands = files
    .slice(explicitScript ? 0 : 1)
    .filter((file) => file && (bin !== "perl" || file !== "-"));
  return { files: operands, backupName, parameter, followSymlinks };
}

/** GNU sed resolves the final symlink component before applying its backup suffix. */
function followEditSymlink(file: string, cwd: string | null): string {
  for (let count = 0; count < 40; count++) {
    try {
      const target = readlinkSync(isAbsolute(file) ? file : `${cwd}/${file}`);
      const directoryEnd = file.lastIndexOf("/") + 1;
      file = isAbsolute(target) ? target : file.slice(0, directoryEnd) + target;
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["EINVAL", "ENOENT", "ENOTDIR"].includes(String(error.code))
      )
        return file;
      throw error;
    }
  }
  throw new TargetResolutionError("符号链接循环或层级过深");
}

function normalAbsolute(cwd: string | null, path: string): string {
  if (!cwd && !isAbsolute(path)) throw new TargetResolutionError("相对路径缺少确定的工作目录");
  return canonicalizeOsPath(cwd ?? "/", path) ?? canonicalizeMaybePath(resolve(cwd ?? "/", path));
}

/** Resolve the existing prefix of a new target, following even a dangling link to its intended path. */
function emergencyAbsolute(cwd: string | null, path: string): string {
  if (!isAbsolute(path) && (!cwd || !isAbsolute(cwd)))
    throw new TargetResolutionError("相对路径缺少确定的工作目录");
  let current = isAbsolute(path) ? path : `${cwd}/${path}`;
  const tail: string[] = [];
  for (let links = 0; links < 40; ) {
    try {
      return resolve(realpathSync.native(current), ...tail.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") throw new TargetResolutionError("符号链接循环或层级过深");
      if (code !== "ENOENT" || current === "/") throw error;
    }
    try {
      const link = readlinkSync(current);
      current = isAbsolute(link) ? link : `${dirname(current)}/${link}`;
      links++;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const component = basename(current);
      if (!["ENOENT", "EINVAL"].includes(code ?? "") || component === "..")
        throw new TargetResolutionError("无法确定写入目标");
      tail.push(component);
      current = dirname(current);
    }
  }
  throw new TargetResolutionError("符号链接循环或层级过深");
}

/** Resolve the existing prefix before appending missing components. Never fold .. through a link. */
function removalPath(cwd: string | null, path: string): string {
  if (!isAbsolute(path) && (!cwd || !isAbsolute(cwd)))
    throw new TargetResolutionError("相对路径缺少确定的工作目录");
  let current = isAbsolute(path) ? path : `${cwd}/${path}`;
  const tail: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync.native(current), ...tail.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") throw new TargetResolutionError("符号链接循环或层级过深");
      if (code !== "ENOENT" || current === "/") throw error;
      tail.push(basename(current));
      current = dirname(current);
    }
  }
}

function isRemoval({ prefix }: ShellInvocation): boolean {
  return (
    prefix.bin === "rm" ||
    (prefix.bin === "git" && extractGitSubcommand(["git", ...prefix.args])?.subcmd === "rm")
  );
}

const tarLongValues = new Set([
  "--directory",
  "--file",
  "--exclude",
  "--exclude-from",
  "--files-from",
  "--strip-components",
  "--to-command",
  "--transform",
  "--blocking-factor",
  "--tape-length",
]);
const tarLongFlags = new Set([
  "--extract",
  "--to-stdout",
  "--gzip",
  "--bzip2",
  "--xz",
  "--zstd",
  "--verbose",
  "--preserve-permissions",
  "--keep-old-files",
  "--no-same-owner",
  "--no-same-permissions",
]);

/** Recognize explicit stdout extraction only when every option has a known argument boundary. */
function tarExtraction(args: string[]) {
  let extract = false;
  let stdout = false;
  let toCommand = false;
  let known = true;
  let directory: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (tarLongValues.has(name)) {
        const value = equals === -1 ? args[++i] : arg.slice(equals + 1);
        known &&= Boolean(value);
        if (name === "--to-command") toCommand = true;
        if (name === "--directory") directory ??= value;
      } else {
        known &&= equals === -1 && tarLongFlags.has(name);
        extract ||= name === "--extract";
        stdout ||= name === "--to-stdout";
      }
    } else if (arg.startsWith("-")) {
      for (let position = 1; position < arg.length; position++) {
        const flag = arg[position];
        if ("fCTbX".includes(flag)) {
          const value = arg.slice(position + 1) || args[++i];
          known &&= Boolean(value);
          if (flag === "C") directory ??= value;
          break;
        }
        if (!"xOazjJvpkm".includes(flag)) {
          known = false;
          break;
        }
        extract ||= flag === "x";
        stdout ||= flag === "O";
      }
    }
  }
  return { extract, directory, stdoutOnly: known && stdout && !toCommand, known };
}

/** Separate chmod's mode or read-only reference from the files whose permissions it changes. */
function chmodTargets(args: string[], dynamic: ReadonlySet<string>, fallback: string[]): string[] {
  // Expansions can change both option parsing and the number of file operands.
  if (args.some((arg) => dynamic.has(arg))) throw new TargetResolutionError("写入目标存在动态展开");
  const symbolicMode = /^(?:[ugoa]*[+=-][rwxXstugo]*)+(?:,(?:[ugoa]*[+=-][rwxXstugo]*)+)*$/;
  let reference = false;
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!optionsEnded) {
      if (arg === "--") {
        optionsEnded = true;
        continue;
      }
      if (arg === "--reference" || arg.startsWith("--reference=")) {
        reference = true;
        if (arg === "--reference") i++;
        continue;
      }
      if (/^-[RfhHLvPc]+$/.test(arg) || /^(?:--recursive|--quiet|--silent|--verbose|--changes)$/.test(arg))
        continue;
    }
    const targets = args.slice(reference ? i : i + 1);
    if (!optionsEnded && targets.some((target) => target !== "-" && target.startsWith("-"))) return fallback;
    return reference || /^[0-7]+$/.test(arg) || symbolicMode.test(arg) ? targets : fallback;
  }
  return fallback;
}

/** Extract write paths and optionally identify operands whose descendants can be affected. */
export function writeTargets(
  input: CodexHookInput,
  commands = inspectShell(extractShellCommand(input) ?? "", extractToolWorkdir(input)),
  directoryRemovals?: Set<string>,
  emergencyActive = false,
): string[] {
  if (input.tool_name === "Read") return [];
  const workdir = extractToolWorkdir(input);
  const explicitWorkdir = extractToolWorkdir(input, null);
  const absolute = emergencyActive ? emergencyAbsolute : normalAbsolute;
  const targets = new Set<string>();
  for (const path of extractTouchedFilePaths(input, emergencyActive)) {
    const cwd = emergencyActive ? explicitWorkdir : workdir;
    targets.add(absolute(cwd, path));
    if (emergencyActive) targets.add(resolve(absolute(cwd, dirname(path)), basename(path)));
  }
  const shell = extractShellCommand(input);
  // Check rm operands without a guessed cwd before collecting the existing policy targets.
  const strictRemovals =
    shell && (!explicitWorkdir || !isAbsolute(explicitWorkdir)) && commands.some(isRemoval)
      ? inspectShell(shell, null).filter(isRemoval)
      : null;
  const calls = strictRemovals ? [...strictRemovals, ...commands] : commands;
  for (const [index, call] of calls.entries()) {
    const removalOnly = index < (strictRemovals?.length ?? 0);
    const { prefix, words, redirs } = call;
    const dynamic = new Set(words.filter((word) => word.hasExpansion).map((word) => word.value));
    const git = prefix.bin === "git" ? extractGitSubcommand(["git", ...prefix.args]) : null;
    const bin = git ? (["mv", "rm"].includes(git.subcmd) ? git.subcmd : "git") : prefix.bin;
    const flags = [...prefix.dirs, ...(git?.gitDirFlags ?? [])];
    const args = git?.subArgs ?? prefix.args;
    const endOptions =
      (emergencyActive && bin === "chmod") || ["rm", "mv", "cp", "rsync"].includes(bin ?? "")
        ? args.indexOf("--")
        : -1;
    if (bin === "rm" && args.some((arg) => dynamic.has(arg)))
      throw new TargetResolutionError("写入目标存在动态展开");
    const operands = args.filter((a, i) => a && (!a.startsWith("-") || (endOptions >= 0 && i > endOptions)));
    const paths: string[] = [];
    const deletesFoundPaths = bin === "find" && args.includes("-delete");
    const editsSubtree =
      deletesFoundPaths ||
      ((bin === "chmod" || bin === "chown") &&
        args.some((arg) => arg === "--recursive" || /^-[^-]*R/.test(arg)));
    const writesOperands = git
      ? ["mv", "rm"].includes(git.subcmd)
      : ["chmod", "chown", "tee", "rm", "rmdir", "mv", "touch", "truncate"].includes(bin ?? "") ||
        deletesFoundPaths;
    if (writesOperands)
      paths.push(...(emergencyActive && bin === "chmod" ? chmodTargets(args, dynamic, operands) : operands));
    const edit = bin === "sed" || bin === "gsed" || bin === "perl" ? inPlaceEdit(bin, args) : null;
    if (edit?.files.length && dynamic.has(edit.parameter))
      throw new TargetResolutionError("写入目标存在动态展开");
    if (bin === "tar") {
      const dest = tarCreateDestination(args);
      if (dest) paths.push(dest);
      const extraction = tarExtraction(args);
      const stdoutOnly =
        extraction.stdoutOnly && !prefix.effective("TAR_OPTIONS") && !args.some((arg) => dynamic.has(arg));
      // Retain the previous protection when the option grammar is uncertain.
      const fallback = !extraction.known && args.some((a) => a === "--extract" || /^-[a-zA-Z]*x/.test(a));
      if ((extraction.extract || fallback) && !stdoutOnly) {
        const directory = fallback ? args.findIndex((a) => a === "-C" || a === "--directory") : -1;
        paths.push(extraction.directory ?? (directory >= 0 ? args[directory + 1] : undefined) ?? ".");
      }
    }
    if (bin === "dd") paths.push(...args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)));
    if (bin === "sqlite3") {
      const sql = sqlClientInput(call)!;
      if (
        sql.unknownConnection ||
        (sql.dynamic &&
          (sql.sqliteTargets.length ||
            words.some((word) => word.hasExpansion && word.value.startsWith("file:"))))
      )
        throw new TargetResolutionError("无法确定 SQLite 数据库文件");
      if (!sql.classification.readOnly && sql.database) paths.push(sql.database);
      paths.push(...sql.sqliteTargets);
    }
    if (["python", "python3", "node", "bun"].includes(bin ?? "")) {
      const inline = args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval");
      if (inline >= 0) {
        const program = args[inline + 1] ?? "";
        if (dynamic.has(program)) throw new TargetResolutionError("无法确定内联解释器代码");
        for (const match of program.matchAll(
          /(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|Bun\.write|Path)\(\s*(["'])([^"'\n]+)\1/g,
        )) {
          if (
            !match[0].startsWith("Path(") ||
            /^\s*\)\s*\.\s*(?:write_text|write_bytes|unlink)\(/.test(
              program.slice(match.index! + match[0].length),
            )
          )
            paths.push(match[2]);
        }
        for (const match of program.matchAll(/\bopen\(\s*(["'])([^"'\n]+)\1\s*,\s*(["'])[awx+][^"']*\3/g))
          paths.push(match[2]);
      }
    }
    const dest =
      bin === "rsync"
        ? args.at(-1)
        : ["cp", "mv", "ditto", "install"].includes(bin ?? "")
          ? copyDestination(args)
          : undefined;
    const noTargetDirectory =
      (bin === "mv" || bin === "cp") &&
      args
        .slice(0, endOptions === -1 ? args.length : endOptions)
        .some((arg) => arg === "--no-target-directory" || /^-[^-t]*T/.test(arg));
    for (const cwd of call.cwds) {
      const start = cwd === null ? flags.findLastIndex(isAbsolute) : 0;
      const dirs =
        start >= 0 &&
        !flags.some(
          (flag) => dynamic.has(flag) || words.some((w) => w.hasExpansion && w.value.endsWith(flag)),
        )
          ? resolveGitDirFlags(cwd ?? "/", flags.slice(start))
          : null;
      for (const { op, target, explicitFd } of removalOnly ? [] : redirs) {
        if (
          target &&
          (isFileOutput(op) || (op === Redir.DplOut && !explicitFd && !/^(?:\d+-?|-)$/.test(target.value)))
        ) {
          if (target.hasExpansion) throw new TargetResolutionError("写入目标存在动态展开");
          if (target.value) targets.add(absolute(cwd, target.value));
        }
      }
      const add = (path: string, subtree = false) => {
        if (!path) return;
        if (dynamic.has(path) || dynamic.has("of=" + path) || dynamic.has("--target-directory=" + path))
          throw new TargetResolutionError("写入目标存在动态展开");
        const resolved = bin === "rm" ? removalPath(dirs, path) : absolute(dirs, path);
        targets.add(resolved);
        if (subtree) directoryRemovals?.add(resolved);
        // Rename and unlink also affect the named entry when it is a symbolic link.
        if (subtree && resolved !== resolve(dirs ?? "/", path) && basename(path) !== "..") {
          const entry = resolve(
            bin === "rm" ? removalPath(dirs, dirname(path)) : absolute(dirs, dirname(path)),
            basename(path),
          );
          targets.add(entry);
          directoryRemovals?.add(entry);
        }
      };
      for (const path of paths) {
        const movesSource = bin === "mv" && path !== dest;
        const movesDestination = bin === "mv" && noTargetDirectory;
        add(path, bin === "rm" || bin === "rmdir" || movesSource || movesDestination || editsSubtree);
      }
      if (edit) {
        for (const file of edit.files) {
          add(file);
          const name = edit.followSymlinks ? followEditSymlink(file, dirs) : file;
          const backup = edit.backupName(name);
          if (backup) add(backup);
        }
      }
      if (dest) {
        add(dest);
        const destination = absolute(dirs, dest);
        const directory = statSync(destination, { throwIfNoEntry: false })?.isDirectory();
        const intoExistingDirectory = !noTargetDirectory && directory;
        if (bin === "mv" && !intoExistingDirectory) {
          add(dest, true);
          continue;
        }
        for (const operand of operands) {
          if (operand === dest) continue;
          if (dynamic.has(operand)) {
            // A fixed file target does not depend on the source basename. A missing target
            // could also restore a deleted directory, so check its frozen descendants.
            if (directory) throw new TargetResolutionError("写入目标存在动态展开");
            if (directory === undefined) add(dest, true);
            continue;
          }
          // ditto merges directories. rsync and BSD cp copy contents for a trailing slash.
          const copiesContents =
            bin === "ditto" ||
            ((bin === "rsync" || (bin === "cp" && process.platform === "darwin")) && operand.endsWith("/"));
          const writesSubtree =
            bin === "mv" ||
            copiesContents ||
            noTargetDirectory ||
            statSync(absolute(dirs, operand), { throwIfNoEntry: false })?.isDirectory();
          if (intoExistingDirectory && !(writesSubtree && copiesContents)) {
            add(resolve(destination, basename(operand)), writesSubtree);
          } else if (writesSubtree) {
            add(dest, true);
          }
        }
      }
    }
  }
  return [...targets];
}
