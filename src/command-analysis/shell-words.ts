import {
  createSourceIndex,
  LangVariant,
  parse,
  splitBraces,
  type Assign,
  type BaseNode,
  type CallExpr,
  type Redirect,
  type Stmt,
  type Word,
  type WordPart,
} from "sh-syntax/sync";
import { decodeAnsiC } from "./shell-ansi";
import { homedir } from "node:os";

export function shellSource(text: string) {
  if (text.includes("\0")) throw new Error("shell 命令包含 NUL");
  const ast = parse(text, { variant: LangVariant.LangBash });
  const offset = createSourceIndex(text);
  const source = ({ start, end }: BaseNode) => text.slice(offset(start), offset(end));
  return { ast, source, text, offset };
}

export type ShellSource = ReturnType<typeof shellSource>;

export function projectShell<T>(text: string, fallback: T, project: (source: ShellSource) => T): T {
  try {
    return project(shellSource(text));
  } catch {
    return fallback;
  }
}

export interface ShellToken {
  value: string;
  isEnvAssign: boolean;
  hasExpansion?: boolean;
}

export interface ShellWord extends ShellToken {
  start: number;
  end: number;
  pathnameExpansion?: true;
  staticHomePath?: true;
  quotedScalarExpansion?: true;
}

/** Expand only a statically identified, unquoted shell home prefix. */
export function expandStaticHomePath(word: ShellWord): string {
  return word.staticHomePath ? homedir() + word.value.slice(1) : word.value;
}

/** Locate a legal bracket expression in a pattern whose quoted metacharacters are masked. */
function hasPathnameExpansion(pattern: string): boolean {
  if (/[*?]/.test(pattern)) return true;
  let firstMember = -1;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "/") {
      firstMember = -1;
    } else if (char === "]" && firstMember !== -1 && i > firstMember) {
      return true;
    } else if (char === "[" && firstMember === -1) {
      firstMember = i + 1;
      if (pattern[firstMember] === "!" || pattern[firstMember] === "^") firstMember++;
    }
  }
  return false;
}

export function shellWord(
  node: Word,
  source: ShellSource,
  context: "word" | "heredoc" | "literal" = "word",
): ShellWord {
  const span = { start: node.start, end: node.end, isEnvAssign: false };
  if (context === "literal")
    return {
      ...span,
      value: node.parts.map((p) => (p.type === "Lit" ? p.value : source.source(p))).join(""),
    };
  let dynamic =
    context === "word" &&
    node.parts.some((part) => part.type === "Lit" && part.value.includes("{")) &&
    splitBraces(node).changed;
  const [first] = node.parts;
  const homePrefix =
    first?.type === "Lit" &&
    (first.value.startsWith("~/") || (first.value === "~" && node.parts.length === 1));
  let home = false;
  const couldGlob =
    context === "word" && node.parts.some((part) => part.type === "Lit" && /[*?\[]/.test(part.value));
  let pattern = "";
  // Keep path separators and one ordinary member per quoted non-separator segment.
  const mask = (value: string) => value.replace(/[^/]+/g, "x");
  function partValue(part: WordPart, quote: "unquoted" | "double" | "heredoc"): string {
    if (part.type === "Lit") {
      if (quote === "unquoted") {
        const unescaped = part.value.replace(/\\./gs, "");
        if (unescaped.startsWith("~")) {
          if (part === first && homePrefix) home = true;
          else dynamic = true;
        }
        if (couldGlob)
          pattern += part.value.replace(/\\(.)/gs, (_, char: string) => (char === "\n" ? "" : mask(char)));
      }
      return part.value.replace(
        quote === "unquoted" ? /\\(.)/gs : quote === "double" ? /\\([$"\x60\\\n])/g : /\\([$\x60\\\n])/g,
        (_, char: string) => (char === "\n" ? "" : char),
      );
    }
    if (part.type === "SglQuoted") return part.dollar ? decodeAnsiC(part.value) : part.value;
    if (part.type === "DblQuoted") {
      if (part.dollar) dynamic = true;
      return part.parts.map((child) => partValue(child, "double")).join("");
    }
    dynamic = true;
    return source.source(part);
  }
  const value = node.parts
    .map((part) => {
      const value = partValue(part, context === "heredoc" ? "heredoc" : "unquoted");
      if (couldGlob && part.type !== "Lit") pattern += mask(value);
      return value;
    })
    .join("");
  const glob = couldGlob && hasPathnameExpansion(pattern);
  // A sole double-quoted named variable expands to one argument, including when empty.
  const quotedScalarExpansion =
    context === "word" &&
    dynamic &&
    node.parts.length === 1 &&
    first.type === "DblQuoted" &&
    !first.dollar &&
    first.parts.length === 1 &&
    first.parts[0].type === "ParamExp" &&
    /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/.test(value);
  // The home directory still needs shell expansion for path-sensitive callers.
  return {
    ...span,
    value,
    ...(dynamic || home || glob ? { hasExpansion: true } : {}),
    ...(!dynamic && !home && glob ? { pathnameExpansion: true } : {}),
    ...(home && !dynamic && !glob ? { staticHomePath: true } : {}),
    ...(quotedScalarExpansion ? { quotedScalarExpansion: true } : {}),
  };
}

export function shellAssignment(node: Assign, source: ShellSource): ShellWord {
  const word = node.value && shellWord(node.value, source);
  const dynamic = !!word?.hasExpansion || !!node.array || !!node.index || node.append;
  return {
    value: node.name ? node.name.value + (node.naked ? "" : "=" + (word?.value ?? "")) : source.source(node),
    start: node.start,
    end: node.end,
    isEnvAssign: !!node.name && !node.naked,
    ...(dynamic ? { hasExpansion: true } : {}),
  };
}

export function statementSource(stmt: Stmt, source: ShellSource): string {
  const end = stmt.semicolon.line ? stmt.semicolon.offset : stmt.end;
  return source.text.slice(source.offset(stmt.start), source.offset(end)).trim();
}

export function redirectEnd(redir: Redirect): number {
  return redir.hdoc ? (redir.word?.end ?? redir.end) : redir.end;
}

export function callWords(cmd: CallExpr, source: ShellSource): ShellWord[] {
  return [
    ...cmd.assigns.map((assign) => shellAssignment(assign, source)),
    ...cmd.args.map((arg) => shellWord(arg, source)),
  ];
}

export function tokenizeSimpleShellCommand(raw: string): string[] | null {
  if (/[\r\n]/.test(raw)) return null;
  return projectShell(raw, null, (source) => {
    const [stmt, extra] = source.ast.stmts;
    if (!stmt) return [];
    if (
      extra ||
      stmt.cmd?.type !== "CallExpr" ||
      stmt.redirs.length ||
      stmt.negated ||
      stmt.background ||
      stmt.coprocess ||
      stmt.semicolon.line
    )
      return null;
    const words = callWords(stmt.cmd, source);
    return words.some((word) => word.hasExpansion) ? null : words.map((word) => word.value);
  });
}
