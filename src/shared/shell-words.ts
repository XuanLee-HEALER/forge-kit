import { createSourceIndex, LangVariant, parse, splitBraces, type Assign, type BaseNode, type Redirect, type Stmt, type Word, type WordPart } from "sh-syntax/sync";
import { decodeAnsiCChunkBytes, type ShellToken } from "./shell-tokens";

export function shellSource(text: string) {
  const ast = parse(text, {variant: LangVariant.LangBash});
  const offset = createSourceIndex(text);
  const source = ({start, end}: BaseNode) => text.slice(offset(start), offset(end));
  return {ast, source, text, offset};
}

export type ShellSource = ReturnType<typeof shellSource>;

export interface ShellWord extends ShellToken {
  start: number;
  end: number;
}

export function shellWord(node: Word, source: ShellSource, context: "word" | "heredoc" = "word"): ShellWord {
  let dynamic = context === "word" &&
    node.parts.some(part => part.type === "Lit" && part.value.includes("{")) && splitBraces(node).changed;
  function partValue(part: WordPart, quote: "unquoted" | "double" | "heredoc"): string {
    if (part.type === "Lit") {
      if (quote === "unquoted" && /(?:^~|[*?\[])/.test(part.value.replace(/\\[^]/g, ""))) dynamic = true;
      return part.value.replace(
        quote === "unquoted" ? /\\([^])/g : quote === "double" ? /\\([$"\x60\\\n])/g : /\\([$\x60\\\n])/g,
        (_, char: string) => char === "\n" ? "" : char,
      );
    }
    if (part.type === "SglQuoted") {
      if (!part.dollar) return part.value;
      const decoded = decodeAnsiCChunkBytes(part.value + "'", 0);
      if (!decoded) throw Error("无法解析 Bash ANSI-C 引号");
      return Buffer.from(decoded.bytes).toString("utf8");
    }
    if (part.type === "DblQuoted") {
      if (part.dollar) dynamic = true;
      return part.parts.map(child => partValue(child, "double")).join("");
    }
    dynamic = true;
    return source.source(part);
  }
  const value = node.parts.map(part => partValue(part, context === "heredoc" ? "heredoc" : "unquoted")).join("");
  return {value, start: node.start, end: node.end, isEnvAssign: false, ...(dynamic ? {hasExpansion: true} : {})};
}

export function shellAssignment(node: Assign, source: ShellSource): ShellWord {
  const word = node.value && shellWord(node.value, source);
  const dynamic = !!word?.hasExpansion || !!node.array || !!node.index || node.append;
  return {
    value: node.name ? node.name.value + (node.naked ? "" : "=" + (word?.value ?? "")) : source.source(node),
    start: node.start, end: node.end, isEnvAssign: !!node.name && !node.naked,
    ...(dynamic ? {hasExpansion: true} : {}),
  };
}

export function statementSource(stmt: Stmt, source: ShellSource): string {
  const end = stmt.semicolon.line ? stmt.semicolon.offset : stmt.end;
  return source.text.slice(source.offset(stmt.start), source.offset(end)).trim();
}

export function redirectEnd(redir: Redirect): number {
  return redir.hdoc ? redir.word?.end ?? redir.end : redir.end;
}
