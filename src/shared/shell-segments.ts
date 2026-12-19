import { BinCmdOperator as Bin, RedirOperator as Redir, walk, type Stmt } from "sh-syntax/sync";
import {
  callWords,
  projectShell,
  redirectEnd,
  shellWord,
  statementSource,
  type ShellWord,
  type ShellToken,
} from "./shell-words";

// Each leaf carries the input edge from its enclosing pipeline.
function* leaves(
  stmts: Stmt[],
  piped = false,
  check?: (stmt: Stmt) => void,
): Generator<{ stmt: Stmt; piped: boolean }> {
  for (const stmt of stmts) {
    check?.(stmt);
    const cmd = stmt.cmd;
    if (cmd?.type === "BinaryCmd" && cmd.x && cmd.y) {
      yield* leaves([cmd.x], piped, check);
      yield* leaves([cmd.y], cmd.op === Bin.Pipe || cmd.op === Bin.PipeAll, check);
    } else yield { stmt, piped };
    piped = false;
  }
}

export function splitShellSegments(cmd: string, pipedInputs?: Set<number>): string[] {
  return projectShell(cmd, [], (source) =>
    Array.from(leaves(source.ast.stmts), ({ stmt, piped }, index) => {
      if (piped) pipedInputs?.add(index);
      return statementSource(stmt, source);
    }),
  );
}

export function splitShellTokensWithMeta(segment: string): ShellToken[] | null {
  return projectShell(segment, null, (source) => {
    const [stmt, extra] = source.ast.stmts;
    if (!stmt) return [];
    if (extra || (stmt.cmd && stmt.cmd.type !== "CallExpr")) return null;
    const words = stmt.cmd ? callWords(stmt.cmd, source) : [];
    for (const redir of stmt.redirs) {
      const target = redir.word && shellWord(redir.word, source);
      const raw = source.text.slice(source.offset(redir.start), source.offset(target?.start ?? redir.end));
      const operator = { start: redir.start, end: redir.end, value: raw.trimEnd(), isEnvAssign: false };
      if (!target) words.push(operator);
      else if (raw !== operator.value) words.push(operator, target);
      else words.push({ ...target, start: redir.start, value: raw + target.value });
    }
    const tokens: ShellToken[] = words
      .sort((a, b) => a.start - b.start)
      .map(({ value, isEnvAssign, hasExpansion }) => ({
        value,
        isEnvAssign,
        ...(hasExpansion && { hasExpansion }),
      }));
    if (stmt.negated) tokens.unshift({ value: "!", isEnvAssign: false });
    return tokens;
  });
}

export function splitShellTokens(segment: string) {
  return splitShellTokensWithMeta(segment)?.map((token) => token.value) ?? null;
}

export function hasUnquotedRedirect(cmd: string, char: "<" | ">") {
  return projectShell(cmd, false, (source) =>
    Array.from(leaves(source.ast.stmts)).some(({ stmt }) =>
      stmt.redirs.some((redir) =>
        cmd
          .slice(source.offset(redir.opPos.offset), source.offset(redir.word?.start ?? redir.end))
          .includes(char),
      ),
    ),
  );
}

export function stripUnquotedShellRedirections(cmd: string, outputPaths?: string[]) {
  return projectShell(cmd, cmd, (source) => {
    const ranges = Array.from(leaves(source.ast.stmts)).flatMap(({ stmt }) =>
      stmt.redirs.flatMap((redir) => {
        if (outputPaths && redir.word && isFileOutput(redir.op))
          outputPaths.push(shellWord(redir.word, source).value);
        return [{ start: redir.start, end: redirectEnd(redir) }, ...(redir.hdoc ? [redir.hdoc] : [])];
      }),
    );
    let end = 0,
      text = "";
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      text += cmd.slice(source.offset(end), source.offset(range.start));
      end = Math.max(end, range.end);
    }
    return (text + cmd.slice(source.offset(end))).trim();
  });
}

const inputOps: ReadonlySet<number> = new Set([
  Redir.RdrIn,
  Redir.DplIn,
  Redir.DplOut,
  Redir.Hdoc,
  Redir.DashHdoc,
  Redir.WordHdoc,
]);
export const isFileOutput = (op: number) => !inputOps.has(op);

export function evidenceShellCalls(
  cmd: string,
  allowStatementSequence = false,
): { raw: string; words: ShellWord[]; redirected: boolean }[] | null {
  return projectShell(cmd, null, (source) => {
    if (allowStatementSequence)
      walk(source.ast, (node) => {
        if (node.type === "CmdSubst" || node.type === "ProcSubst")
          throw new Error("Unsupported nested evidence command");
      });
    const header =
      /^[ \t]*set[ \t]+(?:-e|-eu|-euo[ \t]+pipefail|-o[ \t]+errexit)[ \t]*(?:\r?\n|&&|;)[ \t]*/.exec(
        cmd,
      )?.[0];
    const start = header?.length ?? 0;
    function check(stmt: Stmt) {
      if (source.offset(stmt.end) <= start) return;
      if (
        stmt.background ||
        stmt.negated ||
        stmt.coprocess ||
        (!allowStatementSequence && stmt.semicolon.line) ||
        stmt.redirs.some((r) => r.hdoc)
      )
        throw new Error("Unsupported evidence statement");
      const node = stmt.cmd;
      if (
        node?.type === "BinaryCmd" &&
        (node.op !== Bin.AndStmt ||
          !node.x ||
          !node.y ||
          stmt.redirs.length ||
          (!allowStatementSequence &&
            source.offset(node.x.end) > start &&
            /[\r\n]/.test(cmd.slice(source.offset(node.x.end), source.offset(node.y.start)))))
      )
        throw new Error("Unsupported evidence chain");
    }
    let head = false;
    const groups = source.ast.stmts
      .map((root) =>
        Array.from(leaves([root], false, check)).flatMap(({ stmt }) => {
          if (stmt.cmd?.type !== "CallExpr") throw new Error("Unsupported evidence command");
          if (source.offset(stmt.end) <= start) {
            if (head || stmt.redirs.length) throw new Error("Invalid set preamble");
            head = true;
            return [];
          }
          if (stmt.redirs.some((redir) => redir.word && shellWord(redir.word, source).hasExpansion))
            throw new Error("Indeterminate evidence command");
          return [
            {
              raw: statementSource(stmt, source),
              words: callWords(stmt.cmd, source),
              redirected: !!stmt.redirs.length,
            },
          ];
        }),
      )
      .filter((group) => group.length);
    return !allowStatementSequence &&
      groups.length > 1 &&
      (!head || groups.some((group) => group.length !== 1))
      ? null
      : groups.flat();
  });
}
