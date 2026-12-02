import { BinCmdOperator as Bin, RedirOperator as Redir, type Stmt } from "sh-syntax/sync";
import { callWords, projectShell, redirectEnd, shellWord, statementSource, type ShellWord, type ShellToken } from "./shell-words";

// Each leaf carries the input edge from its enclosing pipeline.
function* leaves(stmts: Stmt[], piped = false): Generator<{stmt: Stmt; piped: boolean}> {
  for (const stmt of stmts) {
    const cmd = stmt.cmd;
    if (cmd?.type === "BinaryCmd" && cmd.x && cmd.y) {
      yield* leaves([cmd.x], piped);
      yield* leaves([cmd.y], cmd.op === Bin.Pipe || cmd.op === Bin.PipeAll);
    } else yield {stmt, piped};
    piped = false;
  }
}

export function splitShellSegments(cmd: string, pipedInputs?: Set<number>): string[] {
  return projectShell(cmd, [], source => Array.from(leaves(source.ast.stmts), ({stmt, piped}, index) => {
    if (piped) pipedInputs?.add(index);
    return statementSource(stmt, source);
  }));
}

export function splitShellTokensWithMeta(segment: string): ShellToken[] | null {
  return projectShell(segment, null, source => {
    const [stmt, extra] = source.ast.stmts;
    if (!stmt) return [];
    if (extra || stmt.cmd && stmt.cmd.type !== "CallExpr") return null;
    const words = stmt.cmd ? callWords(stmt.cmd, source) : [];
    for (const redir of stmt.redirs) {
      const target = redir.word && shellWord(redir.word, source);
      const raw = source.text.slice(source.offset(redir.start), source.offset(target?.start ?? redir.end));
      const operator = {start: redir.start, end: redir.end, value: raw.trimEnd(), isEnvAssign: false};
      if (!target) words.push(operator);
      else if (raw !== operator.value) words.push(operator, target);
      else words.push({...target, start: redir.start, value: raw + target.value});
    }
    const tokens: ShellToken[] = words.sort((a, b) => a.start - b.start)
      .map(({value, isEnvAssign, hasExpansion}) => ({value, isEnvAssign, ...(hasExpansion && {hasExpansion})}));
    if (stmt.negated) tokens.unshift({value: "!", isEnvAssign: false});
    return tokens;
  });
}

export function splitShellTokens(segment: string) {
  return splitShellTokensWithMeta(segment)?.map(token => token.value) ?? null;
}

export function hasUnquotedRedirect(cmd: string, char: "<" | ">") {
  return projectShell(cmd, false, source => Array.from(leaves(source.ast.stmts)).some(({stmt}) => stmt.redirs.some(redir =>
    cmd.slice(source.offset(redir.opPos.offset), source.offset(redir.word?.start ?? redir.end)).includes(char))));
}

export function stripUnquotedShellRedirections(cmd: string, outputPaths?: string[]) {
  return projectShell(cmd, cmd, source => {
    const ranges = Array.from(leaves(source.ast.stmts)).flatMap(({stmt}) => stmt.redirs.flatMap(redir => {
      if (outputPaths && redir.word && isFileOutput(redir.op)) outputPaths.push(shellWord(redir.word, source).value);
      return [{start: redir.start, end: redirectEnd(redir)}, ...(redir.hdoc ? [redir.hdoc] : [])];
    }));
    let end = 0, text = "";
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      text += cmd.slice(source.offset(end), source.offset(range.start));
      end = Math.max(end, range.end);
    }
    return (text + cmd.slice(source.offset(end))).trim();
  });
}

const inputOps: ReadonlySet<number> = new Set([Redir.RdrIn, Redir.DplIn, Redir.DplOut, Redir.Hdoc, Redir.DashHdoc, Redir.WordHdoc]);
export const isFileOutput = (op: number) => !inputOps.has(op);

export function evidenceShellCalls(cmd: string): {raw: string; words: ShellWord[]; redirected: boolean}[] | null {
  return projectShell(cmd, null, source => {
    const header = /^[ \t]*set[ \t]+(?:-e|-eu|-euo[ \t]+pipefail|-o[ \t]+errexit)[ \t]*(?:\r?\n|&&|;)[ \t]*/.exec(cmd)?.[0];
    const start = header?.length ?? 0;
    const calls: {raw: string; words: ShellWord[]; redirected: boolean}[] = [];
    let head = false;
    function collect(stmt: Stmt): number {
      if (source.offset(stmt.end) <= start) {
        if (head || stmt.cmd?.type !== "CallExpr" || stmt.redirs.length) throw Error("Invalid set preamble");
        head = true;
        return 0;
      }
      if (stmt.background || stmt.negated || stmt.coprocess || stmt.semicolon.line || stmt.redirs.some(r => r.hdoc))
        throw Error("Unsupported evidence statement");
      const node = stmt.cmd;
      if (node?.type === "BinaryCmd") {
        if (node.op !== Bin.AndStmt || !node.x || !node.y || stmt.redirs.length) throw Error("Unsupported evidence chain");
        const left = collect(node.x);
        if (left && /[\r\n]/.test(cmd.slice(source.offset(node.x.end), source.offset(node.y.start))))
          throw Error("Multiline evidence chain");
        return left + collect(node.y);
      }
      if (node?.type !== "CallExpr") throw Error("Unsupported evidence command");
      const words = callWords(node, source);
      if (stmt.redirs.some(redir => redir.word && shellWord(redir.word, source).hasExpansion))
        throw Error("Indeterminate evidence command");
      calls.push({raw: statementSource(stmt, source), words, redirected: !!stmt.redirs.length});
      return 1;
    }
    const lengths = source.ast.stmts.map(collect).filter(Boolean);
    if (lengths.length > 1 && (!head || lengths.some(length => length !== 1))) return null;
    return calls;
  });
}
