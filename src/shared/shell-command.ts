import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import type { ShellToken } from "./shell-words";

export function unwrapShellPrefix(toks: string[]) {
  let i = 0,
    cleared = false,
    ambiguous = false;
  const env = new Map<string, string>(),
    dirs: string[] = [];
  let split: { index: number; length: number; value: string } | undefined;
  while (!ambiguous && i < toks.length) {
    const assignment = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(toks[i]);
    const name = toks[i].split("/").pop();
    if (assignment) env.set(assignment[1], assignment[2]);
    else if (name === "command" || name === "builtin") {
      while (toks[i + 1] === "--" || (name === "command" && toks[i + 1] === "-p")) i++;
    } else if (name !== "env") break;
    i++;
    if (assignment || name !== "env") continue;
    while (toks[i]?.startsWith("-")) {
      const index = i,
        opt = toks[i++];
      if (opt === "--") break;
      if (["-i", "--ignore-environment", "-"].includes(opt)) {
        env.clear();
        cleared = true;
        continue;
      }
      const arg = /^-(?:([uCPS])([\s\S]*)|-(unset|chdir|split-string)(?:=([\s\S]*))?)$/.exec(opt);
      if (!arg) {
        ambiguous = true;
        break;
      }
      const flag = arg[1] ?? arg[3],
        attached = arg[1] ? arg[2] || undefined : arg[4];
      const value = attached ?? toks[i++];
      if (flag === "S" || flag === "split-string") {
        if (value !== undefined) split = { index, length: i - index, value };
        if (attached === undefined) i--; // Keep the split operand for consumers of the raw prefix.
        ambiguous = true;
        break;
      }
      if (flag === "P") continue;
      if (!value) {
        ambiguous = true;
        break;
      }
      if (flag === "u" || flag === "unset") env.set(value, "");
      else dirs.push(value);
    }
  }
  const environmentOverride = (key: string) => env.get(key) ?? (cleared ? "" : undefined);
  const effective = (key: string) => environmentOverride(key) ?? process.env[key] ?? "";
  return {
    bin: toks[i]?.split("/").pop(),
    args: toks.slice(i + 1),
    effective,
    environmentOverride,
    ambiguous,
    dirs,
    split,
  };
}

/** GNU env's split-string grammar. Expansion of inherited variables makes argv indeterminate. */
export function parseEnvSplitString(text: string): string[] {
  const result: string[] = [];
  let quote = "",
    word = "",
    started = false;
  const flush = () => {
    if (started) result.push(word);
    word = "";
    started = false;
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (!quote && /[ \t\r\n\v\f]/.test(char)) {
      flush();
      continue;
    }
    if (!quote && !started && char === "#") break;
    if (char === quote || (!quote && (char === "'" || char === '"'))) {
      quote = quote ? "" : char;
      started = true;
      continue;
    }
    if (char === "$" && quote !== "'") throw new Error("无法确定 env -S 的变量展开");
    if (char === "\\") {
      const next = text[i + 1];
      if (quote === "'" && next !== "'" && next !== "\\") {
        word += char;
      } else if (next === "c" && !quote) break;
      else if (next === "_" && !quote) {
        flush();
        i++;
        continue;
      } else {
        const escapes: Record<string, string> = {
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
          v: "\v",
          _: " ",
          "\\": "\\",
          '"': '"',
          "'": "'",
          $: "$",
          "#": "#",
        };
        if (!next || !Object.hasOwn(escapes, next)) throw new Error("无效的 env -S 转义");
        word += escapes[next];
        i++;
      }
    } else word += char;
    started = true;
  }
  if (quote) throw new Error("env -S 字符串的引号未闭合");
  flush();
  return result;
}

export function splitLeadingEnv(tokens: ShellToken[]) {
  const first = tokens.findIndex((token) => !token.isEnvAssign);
  const start = first < 0 ? tokens.length : first;
  const values = tokens.map((token) => token.value);
  return { envToks: values.slice(0, start), cmdToks: values.slice(start) };
}

/** Resolve cd using its logical or physical path semantics, including inline environment overrides. */
export function resolveCdTarget(
  cwd: string | null,
  previous: string | null,
  tokens: ShellToken[],
): string | null {
  const {
    envToks,
    cmdToks: [command, ...args],
  } = splitLeadingEnv(tokens);
  if (command !== "cd") return null;
  const { environmentOverride } = unwrapShellPrefix(envToks);
  let physical = false,
    i = 0;
  for (; i < args.length && /^-./.test(args[i]); i++) {
    if (args[i] === "--") {
      i++;
      break;
    }
    if (!/^-[LP]+$/.test(args[i])) return null;
    physical = args[i].endsWith("P");
  }
  if (args.length - i > 1) return null;
  const operand = args[i];
  const target =
    operand === "-"
      ? (environmentOverride("OLDPWD") ?? previous)
      : (operand ?? environmentOverride("HOME") ?? process.env.HOME);
  if (target == null || (!target.startsWith("/") && cwd === null)) return null;
  if (
    operand !== undefined &&
    operand !== "-" &&
    (environmentOverride("CDPATH") ?? process.env.CDPATH) &&
    !/^(?:\/|\.{1,2}(?:\/|$))/.test(target)
  )
    return null;
  try {
    const parts = target.startsWith("/") ? [] : (cwd ?? "").split("/").filter(Boolean);
    let path: string;
    if (physical) {
      if (!target) return null;
      path = realpathSync.native(target.startsWith("/") ? target : cwd + "/" + target);
    } else {
      for (const part of target.split("/")) {
        if (part === "..") {
          if (!statSync("/" + parts.join("/")).isDirectory()) return null;
          parts.pop();
        } else if (part && part !== ".") parts.push(part);
      }
      path = "/" + parts.join("/");
    }
    if (!statSync(path).isDirectory()) return null;
    accessSync(path, fsConstants.X_OK);
    return path;
  } catch {
    return null;
  }
}

/** Resolve the destination operand of a cp command, including GNU target-directory options. */
export function copyDestination(args: string[]): string | undefined {
  for (const [index, option] of args.entries()) {
    if (option === "--") break;
    const target = /^(?:--target-directory(?:=|$)|-[^-]*?t)(.*)$/.exec(option);
    if (target) return target[1] || args[index + 1];
  }
  return args.at(-1);
}

/** Return the archive written by a plain tar create command with read-only inputs. */
export function tarCreateDestination(args: string[]): string | undefined {
  let create = false,
    output: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "-C" || arg === "--directory") {
      i++;
      continue;
    }
    if (arg === "--create") create = true;
    else if (arg === "--file") output = args[++i];
    else if (arg.startsWith("--file=")) output = arg.slice(7);
    else if (/^-[czjJvf]+$/.test(arg)) {
      create ||= arg.includes("c");
      if (arg.includes("f")) {
        if (!arg.endsWith("f")) return;
        output = args[++i];
      }
    } else if (arg.startsWith("-")) return;
  }
  return create ? output : undefined;
}
