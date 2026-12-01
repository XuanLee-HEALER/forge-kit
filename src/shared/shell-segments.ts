import { BinCmdOperator as Bin, RedirOperator as Redir, type Stmt } from "sh-syntax/sync";
import { redirectEnd, shellAssignment, shellSource, shellWord, statementSource, type ShellWord } from "./shell-words";
import type { ShellToken } from "./shell-tokens";

export function splitShellSegments(cmd: string, pipedInputs?: Set<number>): string[] {
  try {
    const source = shellSource(cmd);
    const segments: string[] = [];
    function collect(stmt: Stmt) {
      if (stmt.cmd?.type === "BinaryCmd" && stmt.cmd.x && stmt.cmd.y) {
        collect(stmt.cmd.x);
        if (stmt.cmd.op === Bin.Pipe || stmt.cmd.op === Bin.PipeAll) pipedInputs?.add(segments.length);
        collect(stmt.cmd.y);
      } else segments.push(statementSource(stmt, source));
    }
    source.ast.stmts.forEach(collect);
    return segments;
  } catch {
    return [];
  }
}

export function splitShellTokensWithMeta(segment: string): ShellToken[] | null {
  try {
    const source = shellSource(segment);
    const [stmt] = source.ast.stmts;
    if (!stmt) return [];
    if (source.ast.stmts.length !== 1 || (stmt.cmd && stmt.cmd.type !== "CallExpr")) return null;
    const tokens = stmt.cmd?.type === "CallExpr"
      ? [...stmt.cmd.assigns.map(node => shellAssignment(node, source)), ...stmt.cmd.args.map(node => shellWord(node, source))]
      : [];
    for (const redir of stmt.redirs) {
      const word = redir.word && shellWord(redir.word, source);
      const encoded = source.text.slice(source.offset(redir.start), source.offset(word?.start ?? redir.end));
      const operator: ShellWord = {value: encoded.trimEnd(), start: redir.start, end: redir.end, isEnvAssign: false};
      if (!word) tokens.push(operator);
      else if (/[ \t\n]$/.test(encoded)) tokens.push(operator, word);
      else tokens.push({...operator, value: operator.value + word.value, ...(word.hasExpansion && {hasExpansion: true})});
    }
    tokens.sort((a, b) => a.start - b.start);
    const meta = tokens.map(({value, isEnvAssign, hasExpansion}) => ({value, isEnvAssign, ...(hasExpansion && {hasExpansion})}));
    if (stmt.negated) meta.unshift({value: "!", isEnvAssign: false});
    return meta;
  } catch {
    return null;
  }
}

export function splitShellTokens(segment: string): string[] | null {
  return splitShellTokensWithMeta(segment)?.map(token => token.value) ?? null;
}

export function hasUnquotedRedirect(cmd: string, char: "<" | ">"): boolean {
  try {
    const source = shellSource(cmd);
    return splitTop(source.ast.stmts).some(stmt => stmt.redirs.some(redir =>
      source.text.slice(source.offset(redir.opPos.offset), source.offset(redir.word?.start ?? redir.end)).includes(char)));
  } catch {
    return false;
  }
}

function splitTop(stmts: Stmt[]): Stmt[] {
  return stmts.flatMap(stmt => stmt.cmd?.type === "BinaryCmd" && stmt.cmd.x && stmt.cmd.y
    ? splitTop([stmt.cmd.x, stmt.cmd.y]) : [stmt]);
}

export function hasUnquotedPipe(cmd: string): boolean {
  try {
    const source = shellSource(cmd);
    const hasPipe = (stmt: Stmt): boolean => {
      const node = stmt.cmd;
      return node?.type === "BinaryCmd" && (node.op === Bin.Pipe || node.op === Bin.PipeAll ||
        !!node.x && hasPipe(node.x) || !!node.y && hasPipe(node.y));
    };
    return source.ast.stmts.some(hasPipe);
  } catch {
    return false;
  }
}

export function stripUnquotedShellRedirections(seg: string, outputPaths?: string[]): string {
  try {
    const source = shellSource(seg);
    const redirs = splitTop(source.ast.stmts).flatMap(stmt => stmt.redirs);
    const ranges: {start: number; end: number}[] = [];
    for (const redir of redirs) {
      ranges.push({start: redir.start, end: redirectEnd(redir)});
      if (redir.hdoc) ranges.push(redir.hdoc);
      if (outputPaths && redir.word && isFileOutput(redir.op)) outputPaths.push(shellWord(redir.word, source).value);
    }
    ranges.sort((a, b) => a.start - b.start);
    let from = 0;
    let result = "";
    for (const {start, end} of ranges) {
      if (from < start) result += source.text.slice(source.offset(from), source.offset(start));
      from = Math.max(from, end);
    }
    return (result + source.text.slice(source.offset(from))).trim();
  } catch {
    return seg;
  }
}

export function isFileOutput(op: number): boolean {
  return op !== Redir.RdrIn && op !== Redir.DplIn && op !== Redir.DplOut &&
    op !== Redir.Hdoc && op !== Redir.DashHdoc && op !== Redir.WordHdoc;
}

export function hasOnlyAndSeparators(cmd: string, allowNewlines = false): boolean {
  try {
    const {ast, offset} = shellSource(cmd);
    const simpleAnd = (stmt: Stmt): boolean => {
      if (stmt.background || stmt.negated || stmt.coprocess || stmt.semicolon.line || stmt.redirs.some(r => r.hdoc)) return false;
      const node = stmt.cmd;
      if (node?.type !== "BinaryCmd") return node?.type === "CallExpr";
      return node.op === Bin.AndStmt && !!node.x && !!node.y &&
        !/[\r\n]/.test(cmd.slice(offset(node.x.end), offset(node.y.start))) &&
        simpleAnd(node.x) && simpleAnd(node.y);
    };
    if (!ast.stmts.every(simpleAnd)) return false;
    if (ast.stmts.length > 1 && (!allowNewlines || ast.stmts.some(stmt => stmt.cmd?.type === "BinaryCmd"))) return false;
    return true;
  } catch {
    return false;
  }
}
