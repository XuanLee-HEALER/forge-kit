import { basename, isAbsolute, resolve } from "node:path";
import { statSync } from "node:fs";
import { RedirOperator as Redir } from "sh-syntax/sync";
import { extractGitSubcommand, resolveGitDirFlags } from "../shared/git-cmd";
import { copyDestination, tarCreateDestination } from "../shared/shell-command";
import { isFileOutput } from "../shared/shell-segments";
import { inspectShell } from "../shared/shell-ast";
import { extractShellCommand, extractToolWorkdir, extractTouchedFilePaths, type CodexHookInput } from "../hook-io";
import { canonicalizeMaybePath, canonicalizeOsPath } from "../shared/path";
import { mayWriteSqlite } from "./sql-http";

/** Parse the options that distinguish scripts from input files for in-place edits. */
function inPlaceFiles(bin: "sed" | "perl", args: string[]): string[] {
  const files: string[] = [];
  let inPlace = false, explicitScript = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { files.push(...args.slice(i + 1)); break; }
    if (arg === "-" || !arg.startsWith("-")) {
      files.push(arg);
      if (bin === "perl" || process.platform === "darwin") { files.push(...args.slice(i + 1)); break; }
      continue;
    }
    if (bin === "sed" && /^--(?:in-place|expression|file)(?:=|$)/.test(arg)) {
      if (/^--in-place(?:=|$)/.test(arg)) inPlace = true;
      else { explicitScript = true; if (!arg.includes("=")) i++; }
      continue;
    }
    if (arg.startsWith("--")) continue;
    for (let j = 1; j < arg.length; j++) {
      const option = arg[j];
      if (option === "i") {
        inPlace = true;
        if (bin === "sed" && j === arg.length - 1 && (process.platform === "darwin" || args[i + 1] === "")) i++;
        break;
      }
      if (bin === "sed" ? /[ef]/.test(option) : /[eEIMmF]/.test(option)) {
        if (bin === "sed" || /[eE]/.test(option)) explicitScript = true;
        if (j === arg.length - 1) i++;
        break;
      }
      // Optional operands for these Perl options are attached to the flag.
      if (bin === "perl" && /[0CDlVx]/.test(option)) break;
    }
  }
  return inPlace ? files.slice(explicitScript ? 0 : 1).filter(Boolean) : [];
}

function absolute(cwd: string | null, path: string): string {
  if (cwd === null && !isAbsolute(path)) throw Error("无法确定文件写入目录");
  return canonicalizeOsPath(cwd ?? "/", path) ?? canonicalizeMaybePath(resolve(cwd ?? "/", path));
}

/** Paths written by editor tools, output redirects, and recognizable filesystem operations. */
export function writeTargets(input: CodexHookInput,
  commands = inspectShell(extractShellCommand(input) ?? "", extractToolWorkdir(input)),
): string[] {
  if (input.tool_name === "Read") return [];
  const workdir = extractToolWorkdir(input);
  const targets = new Set(extractTouchedFilePaths(input).filter(Boolean).map(p => absolute(workdir, p)));
  for (const call of commands) {
    const {prefix, words, redirs} = call;
    const dynamic = new Set(words.filter(word => word.hasExpansion).map(word => word.value));
    const git = prefix.bin === "git" ? extractGitSubcommand(["git", ...prefix.args]) : null;
    const bin = git ? (["mv", "rm"].includes(git.subcmd) ? git.subcmd : "git") : prefix.bin;
    const flags = [...prefix.dirs, ...(git?.gitDirFlags ?? [])];
    const args = git?.subArgs ?? prefix.args;
    const operands = args.filter(a => a && !a.startsWith("-"));
    const paths: string[] = [];
    const writesOperands = git ? ["mv", "rm"].includes(git.subcmd) :
      ["chmod","chown","tee","rm","rmdir","mv","touch","truncate"].includes(bin ?? "") ||
      bin === "find" && args.includes("-delete");
    if (writesOperands) paths.push(...operands);
    if (bin === "sed" || bin === "perl") paths.push(...inPlaceFiles(bin, args));
    if (bin === "tar") {
      const dest = tarCreateDestination(args);
      if (dest) paths.push(dest);
      if (args.some(a => a === "--extract" || /^-[a-zA-Z]*x/.test(a))) {
        const directory = args.findIndex(a => a === "-C" || a === "--directory");
        paths.push(directory >= 0 ? args[directory + 1] ?? "." : ".");
      }
    }
    if (bin === "dd") paths.push(...args.filter(a => a.startsWith("of=")).map(a => a.slice(3)));
    if (bin === "sqlite3" && mayWriteSqlite(call, operands.slice(1).join(" "))) paths.push(...operands.slice(0, 1));
    if (["python", "python3", "node", "bun"].includes(bin ?? "")) {
      const inline = args.findIndex(a => a === "-c" || a === "-e" || a === "--eval");
      if (inline >= 0) {
        const program = args[inline + 1] ?? "";
        if (dynamic.has(program)) throw Error("无法确定内联解释器代码");
        for (const match of program.matchAll(/(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|Bun\.write|Path)\(\s*(["'])([^"'\n]+)\1/g)) {
          if (!match[0].startsWith("Path(") || /^\s*\)\s*\.\s*(?:write_text|write_bytes|unlink)\(/.test(program.slice(match.index! + match[0].length)))
            paths.push(match[2]);
        }
        for (const match of program.matchAll(/\bopen\(\s*(["'])([^"'\n]+)\1\s*,\s*(["'])[awx+][^"']*\3/g)) paths.push(match[2]);
      }
    }
    const dest = ["cp","mv","rsync","ditto","install"].includes(bin ?? "") ? copyDestination(args) : undefined;
    for (const cwd of call.cwds) {
      const dirs = cwd && !flags.some(flag => dynamic.has(flag) || words.some(w => w.hasExpansion && w.value.endsWith(flag)))
        ? resolveGitDirFlags(cwd, flags) : null;
      for (const {op, target, explicitFd} of redirs) {
        if (target && (isFileOutput(op) || op === Redir.DplOut && !explicitFd && !/^(?:\d+-?|-)$/.test(target.value))) {
          if (target.hasExpansion) throw Error("无法确定重定向写入目标");
          if (target.value) targets.add(absolute(cwd, target.value));
        }
      }
      const add = (path: string) => {
        if (!path) return;
        if (dynamic.has(path) || dynamic.has("of=" + path) || dynamic.has("--target-directory=" + path))
          throw Error("无法确定文件写入目标");
        targets.add(absolute(dirs, path));
      };
      paths.forEach(add);
      if (dest) {
        add(dest);
        if (statSync(absolute(dirs, dest), {throwIfNoEntry: false})?.isDirectory()) {
          for (const operand of operands.filter(p => p !== dest)) {
            if (dynamic.has(operand)) throw Error("无法确定复制目标文件名");
            add(resolve(absolute(dirs, dest), basename(operand)));
          }
        }
      }
    }
  }
  return [...targets];
}
