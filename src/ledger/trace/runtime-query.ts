import type { Redirect } from "sh-syntax/sync";
import { redactArguments, redactAuditText } from "../../shared/redact";

const runtimeQuery =
  /(?:^|[^\w.-])(?:forge|src\/bin\/cli\.ts|dist\/cli\.js|\.workbench\/bin\/cli\.js)(?:["']?\s+(?:--\s+)?["']?|["']\s*,\s*["'])rt(?:["']?\s+["']?|["']\s*,\s*["'])query\b/;
const queryOption = /(?<![\w-])--(?:expr|param)(?=$|[=\s"'\\])/;

function containsQueryArguments(text: string): boolean {
  if (!queryOption.test(text)) return false;
  const invocation = runtimeQuery.exec(text);
  return invocation !== null && queryOption.test(text.slice(invocation.index + invocation[0].length));
}

// Markdown code spans close at the next delimiter of the same length. Skip
// completed neighboring spans before looking for the one containing this call.
function inlineCodeEnd(line: string, position: number): number | undefined {
  const marks = [...line.matchAll(/`+/g)];
  const following = new Map<number, number>();
  const partners = new Map<number, number>();
  for (let i = marks.length - 1; i >= 0; i--) {
    const width = marks[i][0].length;
    const next = following.get(width);
    if (next !== undefined) partners.set(i, next);
    following.set(width, i);
  }
  for (let i = 0; i < marks.length && marks[i].index! < position; i++) {
    const end = partners.get(i);
    if (end === undefined) continue;
    if (position < marks[end].index!) return marks[end].index! + marks[end][0].length;
    i = end;
  }
}

function hasUnclosedHeredoc(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if ((node as { type?: string }).type === "Redirect") {
    const { RedirOperator: Redir } = require("sh-syntax/sync") as typeof import("sh-syntax/sync");
    const redirect = node as Redirect;
    if ((redirect.op === Redir.Hdoc || redirect.op === Redir.DashHdoc) && !redirect.closePos.line)
      return true;
  }
  return Object.values(node).some(hasUnclosedHeredoc);
}

function commandEnd(lines: string[], start: number, offset: number): number {
  // Most audit text has no runtime query. Initialize the shell parser only for a query boundary.
  const { shellSource } =
    require("../../command-analysis/shell-words") as typeof import("../../command-analysis/shell-words");
  const limit = Math.min(lines.length, start + 256);
  // Parse complete display paragraphs so unrelated prose cannot invalidate the query AST.
  for (let end = start + 1; end <= limit; end++) {
    if (end < lines.length && lines[end].trim()) continue;
    const input = ["forge rt query" + lines[start].slice(offset), ...lines.slice(start + 1, end)].join("\n");
    if (input.length > 65_536) break;
    const continuations: { at: number; length: number }[] = [];
    const script = input.replace(/\\\r?\n/g, (splice, at: number) => {
      continuations.push({ at, length: splice.length });
      return "";
    });
    try {
      const source = shellSource(script);
      const [stmt] = source.ast.stmts;
      if (!stmt || hasUnclosedHeredoc(stmt)) continue;
      let end = source.offset(stmt.end);
      for (const { at, length } of continuations) {
        if (at > end) break;
        end += length;
      }
      return start + input.slice(0, end).split("\n").length - 1;
    } catch {
      // The next paragraph may complete the shell construct.
    }
  }
  return lines.length - 1;
}

export function redactAuditRuntimeCommand(text: string): string {
  const normalize = (value: string) => value.replace(/\\\r?\n/g, "").replace(/\\(["'])/g, "$1");
  if (!containsQueryArguments(normalize(text))) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const begin = i;
    while (i + 1 < lines.length && /\\\r?$/.test(lines[i])) i++;
    let block = lines.slice(begin, i + 1).join("\n");
    if (runtimeQuery.test(normalize(block))) {
      const head = runtimeQuery.exec(lines[begin]);
      // A split/encoded invocation can have quoting outside this display line.
      if (!head) return [...kept, "[runtime query arguments omitted]"].join("\n");
      let argsStart = head.index + head[0].length;
      if (/["']/.test(lines[begin].charAt(argsStart))) argsStart++;
      const inline = inlineCodeEnd(lines[begin], argsStart - 1);
      // A second command or a continuation after an example may introduce more data.
      const endOfExample =
        inline !== undefined &&
        !/\\\s*$/.test(lines[begin]) &&
        !runtimeQuery.test(lines[begin].slice(inline)) &&
        !queryOption.test(lines[begin].slice(inline));
      i = endOfExample ? begin : commandEnd(lines, begin, argsStart);
      block = lines.slice(begin, i + 1).join("\n");
      if (queryOption.test(block)) {
        // Serialized argv and heredocs can continue independently of shell quotes.
        if (/["']\s*,\s*["']rt["']/.test(block))
          return [...kept, "[runtime query arguments omitted]"].join("\n");
        kept.push("[runtime query arguments omitted]");
        continue;
      }
    }
    kept.push(block);
  }
  const result = kept.join("\n");
  return containsQueryArguments(normalize(result)) ? "[runtime query arguments omitted]" : result;
}

export function redactAuditArguments(argv: string[]) {
  const queryCommand = containsQueryArguments(argv.join(" "));
  return redactArguments(argv).map((arg, index) => {
    const previous = argv[index - 1] ?? "";
    if (queryCommand && /^--(?:expr|param)$/.test(previous)) return "***";
    if (queryCommand && /^--(?:expr|param)=/.test(arg)) return arg.slice(0, arg.indexOf("=") + 1) + "***";
    return redactAuditText(redactAuditRuntimeCommand(arg));
  });
}
