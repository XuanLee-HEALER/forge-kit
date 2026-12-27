import { RedirOperator as Redir, type CallExpr, type Redirect } from "sh-syntax/sync";
import { parseEnvSplitString, unwrapShellPrefix } from "./shell-command";
import { callWords, shellWord, type ShellSource, type ShellWord } from "./shell-words";

import { type Directory, nestedShellLimit, keys, unknown } from "./shell-ast-scope";
export type ShellRedirection = {
  op: number;
  fd: string;
  explicitFd: boolean;
  target?: ShellWord;
  heredoc?: ShellWord;
};

export type Input = {
  redirect?: ShellRedirection;
  pipeline?: true;
  producer?: ShellInvocation;
  unknown?: true;
  indirect?: true;
};

export type ShellInvocation = {
  raw: string;
  words: ShellWord[];
  prefix: ReturnType<typeof unwrapShellPrefix>;
  cwds: Directory[];
  // Present only in the opt-in home projection; null represents an indeterminate shell HOME.
  staticHomeDirectory?: Directory;
  redirs: ShellRedirection[];
  stdin: Input;
  inheritedDbSettings: string[];
  uncertainScript?: boolean;
  functionInvocation?: boolean;
};

export const sqlClients = new Set(["usql", "psql", "mysql", "sqlite3", "clickhouse-client"]);

export const stdinOps: ReadonlySet<number> = new Set([
  Redir.RdrIn,
  Redir.RdrInOut,
  Redir.DplIn,
  Redir.Hdoc,
  Redir.DashHdoc,
  Redir.WordHdoc,
]);

/** Project a redirection with its effective descriptor and heredoc expansion semantics. */
export function projectRedirection(redir: Redirect, source: ShellSource): ShellRedirection {
  const { op } = redir;
  const target = redir.word ? shellWord(redir.word, source) : undefined;
  const quotedDelimiter = redir.word?.parts.some((part) => part.type !== "Lit" || part.value.includes("\\"));
  const heredoc = redir.hdoc
    ? shellWord(redir.hdoc, source, quotedDelimiter ? "literal" : "heredoc")
    : undefined;
  if (heredoc && op === Redir.DashHdoc) heredoc.value = heredoc.value.replace(/^\t+/gm, "");
  return { op, explicitFd: !!redir.n, fd: redir.n?.value ?? (stdinOps.has(op) ? "0" : "1"), target, heredoc };
}

function invocationWords(words: ShellWord[]) {
  const values = () => words.map((word) => word.value);
  let prefix = unwrapShellPrefix(values());
  for (let depth = 0; prefix.split || prefix.bin === "exec"; depth++) {
    if (depth >= nestedShellLimit) throw new Error("shell 包装命令嵌套超过安全检查上限");
    if (prefix.split) {
      const { index, length, value } = prefix.split;
      const replaced = words.slice(index, index + length);
      if (replaced.some((word) => word.hasExpansion)) throw new Error("无法确定 env -S 参数");
      const expanded = parseEnvSplitString(value).map((value) => ({
        value,
        start: replaced[0].start,
        end: replaced.at(-1)!.end,
        isEnvAssign: false,
      }));
      words = [...words.slice(0, index), ...expanded, ...words.slice(index + length)];
    } else {
      const executable = words.length - prefix.args.length - 1;
      let i = executable + 1,
        clear = false;
      for (; /^-[acl]+$/.test(words[i]?.value ?? ""); i++) {
        if (words[i].value.includes("c")) clear = true;
        if (words[i].value.includes("a")) i++;
      }
      if (words[i]?.value === "--") i++;
      const envFlags = clear ? ["env", "-i"].map((value) => ({ ...words[executable], value })) : [];
      words = [...words.slice(0, executable), ...envFlags, ...words.slice(i)];
    }
    prefix = unwrapShellPrefix(values());
  }
  return { words, prefix };
}

/** Decode the call and its wrapper environment; an indeterminate executable is an error. */
export function projectCall(cmd: CallExpr, file: ShellSource, trackedKeys = keys) {
  const original = callWords(cmd, file);
  const { words, prefix } = invocationWords(original);
  const executable = words.length - prefix.args.length - 1;
  if (prefix.bin && words[executable]?.hasExpansion) throw new Error("无法确定 shell 命令名");
  const overrides = new Map<string, string[]>();
  for (const key of trackedKeys) {
    const value = prefix.environmentOverride(key);
    if (value === undefined) continue;
    const assignment = words.slice(0, executable).findLast((word) => word.value.startsWith(key + "="));
    overrides.set(key, [
      assignment?.hasExpansion && assignment.value === key + "=" + value ? unknown : value,
    ]);
  }
  const name = original[cmd.assigns.length]?.value;
  return { words, prefix, overrides, name, dynamic: words.some((word) => word.hasExpansion) };
}

/** Undefined means no explicit stdin, null means the input is indeterminate. */
export function staticStdin({ stdin }: ShellInvocation): string | undefined | null {
  if (stdin.unknown) return null;
  if (stdin.redirect) {
    const { op, target, heredoc } = stdin.redirect;
    if (heredoc) return heredoc.hasExpansion ? null : heredoc.value;
    if (op === Redir.WordHdoc && target && !target.hasExpansion) return target.value + "\n";
    return null;
  }
  if (!stdin.pipeline) return undefined;
  const producer = stdin.producer;
  if (
    !producer ||
    producer.functionInvocation ||
    producer.words.some((word) => word.hasExpansion) ||
    producer.redirs.length
  )
    return null;
  const { bin, args } = producer.prefix;
  if (bin === "echo" && !args.some((a) => a.startsWith("-") || a.includes("\\")))
    return args.join(" ") + "\n";
  if (bin === "printf" && /^(?:%s|%s\\n)$/.test(args[0] ?? "") && args.length === 2)
    return args[1] + (args[0] === "%s" ? "" : "\n");
  if (bin === "printf" && args.length === 1 && !/[%\\]/.test(args[0])) return args[0];
  return null;
}
/** Extract an inline shell script when available and mark indeterminate stdin on the call. */
export function nestedText(call: ShellInvocation): string | undefined {
  const { bin, args } = call.prefix;
  if (bin === "eval") {
    if (call.words.some((word) => word.hasExpansion)) throw new Error("无法确定 eval 脚本");
    return args.join(" ");
  }
  if (!["sh", "bash", "dash", "zsh", "ksh"].includes(bin ?? "")) return;
  let i = 0,
    readStdin = false;
  for (; i < args.length && args[i] !== "--" && args[i].startsWith("-"); i++) {
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(args[i])) {
      const word = call.words[call.words.length - args.length + i + 1];
      if (!word || word.hasExpansion) throw new Error("无法确定 shell 的 -c 脚本");
      return word.value;
    }
    readStdin ||= /^-[A-Za-z]*s[A-Za-z]*$/.test(args[i]);
    if (args[i] === "-o" || args[i] === "-O") i++;
  }
  if (args[i] === "--") i++;
  if (i === args.length || readStdin) {
    const text = staticStdin(call);
    if (text !== null) return text;
    call.uncertainScript = true;
  }
}
