import { BinCmdOperator as Bin, CaseOperator as Case, RedirOperator as Redir, type BaseNode, type Command, type Redirect, type Stmt } from "sh-syntax/sync";
import { parseEnvSplitString, resolveCdTarget, unwrapShellPrefix } from "./shell-command";
import { redirectEnd, shellAssignment, shellSource, shellWord, statementSource, type ShellSource, type ShellWord } from "./shell-words";
import { canonicalizeOsPath } from "./path";
import { isAbsolute, resolve } from "node:path";

type Directory = string | null;
type Directories = Directory[];
type Flow = {pass: Directories; fail: Directories};
const union = (...values: Directories[]): Directories => [...new Set(values.flat())];
const outcomes = (cwds: Directories): Flow => ({pass: cwds, fail: cwds});
const possible = (flow: Flow) => union(flow.pass, flow.fail);

export type ShellRedirection = {
  op: number;
  fd: string;
  explicitFd: boolean;
  target?: ShellWord;
  heredoc?: ShellWord;
};

type Input = {
  redirect?: ShellRedirection;
  pipeline?: true;
  producer?: ShellInvocation;
  functionInputs?: Set<Input>;
  unknown?: true;
  indirect?: true;
};

export type ShellInvocation = {
  raw: string;
  words: ShellWord[];
  prefix: ReturnType<typeof unwrapShellPrefix>;
  cwds: Directories;
  redirs: ShellRedirection[];
  stdin: Input;
  inheritedDbSettings: string[];
  uncertainScript?: boolean;
  readsScriptFromStdin?: boolean;
  functionInvocation?: boolean;
};

export const sqlClients = new Set(["usql", "psql", "mysql", "sqlite3", "clickhouse-client"]);

const stdinOps: ReadonlySet<number> = new Set([Redir.RdrIn, Redir.RdrInOut, Redir.DplIn, Redir.Hdoc, Redir.DashHdoc, Redir.WordHdoc]);

function inputRedirection({op, fd}: ShellRedirection): boolean {
  return stdinOps.has(op) && fd === "0";
}

function projectRedirection(redir: Redirect, source: ShellSource): ShellRedirection {
  const {op} = redir;
  const target = redir.word ? shellWord(redir.word, source) : undefined;
  const quotedDelimiter = redir.word?.parts.some(part => part.type !== "Lit" || part.value.includes("\\"));
  const heredoc = redir.hdoc ? shellWord(redir.hdoc, source, quotedDelimiter ? "word" : "heredoc") : undefined;
  if (heredoc && quotedDelimiter) {
    // The upstream parser emits literal parts when any part of the delimiter is quoted.
    heredoc.value = redir.hdoc!.parts.map(part => part.type === "Lit" ? part.value : source.source(part)).join("");
    delete heredoc.hasExpansion;
  }
  if (heredoc && op === Redir.DashHdoc) heredoc.value = heredoc.value.replace(/^\t+/gm, "");
  return {op, explicitFd: !!redir.n, fd: redir.n?.value ?? (stdinOps.has(op) ? "0" : "1"), target, heredoc};
}

function invocationWords(words: ShellWord[]) {
  const values = () => words.map(word => word.value);
  let prefix = unwrapShellPrefix(values());
  for (let depth = 0; prefix.split || prefix.bin === "exec"; depth++) {
    if (depth >= nestedShellLimit) throw Error("shell 包装命令嵌套超过安全检查上限");
    if (prefix.split) {
      const {index, length, value} = prefix.split;
      const replaced = words.slice(index, index + length);
      if (replaced.some(word => word.hasExpansion)) throw Error("无法确定 env -S 参数");
      const expanded = parseEnvSplitString(value).map(value =>
        ({value, start: replaced[0].start, end: replaced.at(-1)!.end, isEnvAssign: false}));
      words = [...words.slice(0, index), ...expanded, ...words.slice(index + length)];
    } else {
      const executable = words.length - prefix.args.length - 1;
      let i = executable + 1, clear = false;
      for (; /^-[acl]+$/.test(words[i]?.value ?? ""); i++) {
        if (words[i].value.includes("c")) clear = true;
        if (words[i].value.includes("a")) i++;
      }
      if (words[i]?.value === "--") i++;
      const envFlags = clear ? ["env", "-i"].map(value => ({...words[executable], value})) : [];
      words = [...words.slice(0, executable), ...envFlags, ...words.slice(i)];
    }
    prefix = unwrapShellPrefix(values());
  }
  return {words, prefix};
}

/** Undefined means no explicit stdin, null means the input is indeterminate. */
export function staticStdin({stdin}: ShellInvocation): string | undefined | null {
  if (stdin.unknown) return null;
  if (stdin.redirect) {
    const {op, target, heredoc} = stdin.redirect;
    if (heredoc) return heredoc.hasExpansion ? null : heredoc.value;
    if (op === Redir.WordHdoc && target && !target.hasExpansion) return target.value + "\n";
    return null;
  }
  if (!stdin.pipeline) return undefined;
  const producer = stdin.producer;
  if (!producer || producer.functionInvocation || producer.words.some(word => word.hasExpansion) || producer.redirs.length) return null;
  const {bin, args} = producer.prefix;
  if (bin === "echo" && !args.some(a => a.startsWith("-") || a.includes("\\"))) return args.join(" ") + "\n";
  if (bin === "printf" && /^(?:%s|%s\\n)$/.test(args[0] ?? "") && args.length === 2)
    return args[1] + (args[0] === "%s" ? "" : "\n");
  if (bin === "printf" && args.length === 1 && !/[%\\]/.test(args[0])) return args[0];
  return null;
}

function shellScript(invocation: ShellInvocation): {text: string; inline: boolean} | null {
  const {bin, args} = invocation.prefix;
  if (bin === "eval") {
    if (invocation.words.some(word => word.hasExpansion)) throw Error("无法确定 eval 的脚本参数");
    return {text: args.join(" "), inline: true};
  }
  if (!["sh", "bash", "dash", "zsh", "ksh"].includes(bin ?? "")) return null;
  let i = 0;
  for (; i < args.length && args[i] !== "--" && args[i].startsWith("-"); i++) {
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[i])) {
      const script = invocation.words.at(-(args.length - i - 1));
      if (!args[i + 1] || !script || script.hasExpansion) {
        if (args[i + 1] === "") return {text: "", inline: false};
        throw Error("无法确定 shell 的 -c 脚本参数");
      }
      return {text: script.value, inline: false};
    }
    if (args[i] === "-o" || args[i] === "-O") i++;
  }
  if (args[i] === "--") i++;
  if (i === args.length || args.slice(0, i).some(arg => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(arg))) {
    invocation.readsScriptFromStdin = true;
    const text = staticStdin(invocation);
    if (typeof text === "string") return {text, inline: false};
    if (text === null) invocation.uncertainScript = true;
  }
  return null;
}

const nestedShellLimit = 24;
const maxDirectories = 64;
const noInput: Input = {};
const unknownInput: Input = {unknown: true};
const dbAssignment = /^(?:PGHOST|PGHOSTADDR|PGSERVICE|PGSERVICEFILE|MYSQL_HOST|CLICKHOUSE_HOST)=/;

function connectionAssignments(words: ShellWord[]): string[] {
  return words.filter(word => word.isEnvAssign && dbAssignment.test(word.value)).map(word => word.value);
}

/** Resolve a function's input for each inspected call, including calls in other functions. */
function callInputs(input: Input, seen = new Set<Set<Input>>()): Input[] {
  const inputs = input.functionInputs;
  if (!inputs?.size) return [inputs ? noInput : input];
  if (seen.has(inputs) || seen.size >= nestedShellLimit) return [unknownInput];
  seen.add(inputs);
  const resolved = new Set<Input>();
  for (const source of inputs) {
    for (const candidate of callInputs(source, seen)) resolved.add(candidate);
    if (resolved.size > maxDirectories) break;
  }
  seen.delete(inputs);
  return resolved.size > maxDirectories ? [unknownInput] : [...resolved];
}

export function inspectShell(text: string, cwd: string): ShellInvocation[] {
  const commands: ShellInvocation[] = [];
  let depth = 0;

  function inspect(source: ShellSource, cwds: Directories, input: Input, inheritedSettings = new Set<string>()): Flow {
    let settings = new Set(inheritedSettings);
    let lastpipe = false;
    type FunctionSummary = {entry: Directories; exit: Flow; calls: ShellInvocation[] | null; inputs: Set<Input>};
    let functions = new Map<string, FunctionSummary[]>();
    const namedCalls = new Map<ShellInvocation, string>();

    function bindFunctionContext(definition: FunctionSummary, invocation: ShellInvocation, seen: Set<FunctionSummary>) {
      if (!definition.calls) return;
      definition.inputs.add(invocation.stdin);
      const selectors = [...invocation.inheritedDbSettings, ...connectionAssignments(invocation.words)];
      let changed = false;
      // Even calls with their own input redirects inherit the function's connection settings.
      for (const call of definition.calls) {
        const merged = [...new Set([...call.inheritedDbSettings, ...selectors])];
        changed ||= merged.length !== call.inheritedDbSettings.length;
        call.inheritedDbSettings = merged;
      }
      if (seen.has(definition) && !changed) return;
      seen.add(definition);
      for (const call of definition.calls) {
        const name = namedCalls.get(call);
        if (!name) continue;
        for (const target of functions.get(name) ?? []) {
          call.functionInvocation = true;
          bindFunctionContext(target, call, seen);
        }
      }
    }
    function isolated(run: () => void) {
      const previousFunctions = functions, previousSettings = settings, previousLastpipe = lastpipe;
      functions = new Map(functions);
      settings = new Set(settings);
      try { run(); } finally { functions = previousFunctions; settings = previousSettings; lastpipe = previousLastpipe; }
    }

    function rememberDbSettings(values: ShellWord[]) {
      for (const value of connectionAssignments(values)) settings.add(value);
    }

    function statements(nodes: Stmt[], dirs: Directories, stdin: Input): Flow {
      let flow = {pass: dirs, fail: [] as Directories};
      for (const node of nodes) flow = statement(node, possible(flow), stdin);
      return flow;
    }

    // Reach command and process substitutions anywhere, including inside arithmetic and
    // parameter expansion nodes that hold AST children in records rather than lists.
    function expansions(node: unknown, dirs: Directories, stdin: Input): void {
      if (Array.isArray(node)) {
        for (const child of node) expansions(child, dirs, stdin);
      } else if (node && typeof node === "object") {
        const entry = node as BaseNode;
        if (entry.type === "CmdSubst" || entry.type === "ProcSubst") {
          isolated(() => statements((node as {stmts: Stmt[]}).stmts, dirs, stdin));
          return;
        }
        for (const value of Object.values(node)) expansions(value, dirs, stdin);
      }
    }

    function statement(node: Stmt, dirs: Directories, inherited: Input): Flow {
      if (!dirs.length) return outcomes(dirs);
      if (dirs.length > maxDirectories) dirs = [null];
      const redirs = node.redirs.map(redir => projectRedirection(redir, source));
      node.redirs.forEach(redir => {
        expansions(redir.word, dirs, inherited);
        expansions(redir.hdoc, dirs, inherited);
      });
      const redirect = redirs.findLast(inputRedirection);
      const stdin = redirect ? {redirect} : inherited;
      const cmd = node.cmd;
      let flow: Flow;
      if (!cmd || cmd.type === "CallExpr") {
        expansions(cmd, dirs, inherited);
        const parsed = invocationWords(cmd ? [
          ...cmd.assigns.map(assign => shellAssignment(assign, source)),
          ...cmd.args.map(arg => shellWord(arg, source)),
        ] : []);
        const invocation: ShellInvocation = {raw: statementSource(node, source), ...parsed, cwds: dirs, redirs, stdin, inheritedDbSettings: [...settings]};
        if (cmd?.type === "CallExpr" && !cmd.args.length) rememberDbSettings(parsed.words);
        commands.push(invocation);
        const {bin, args, dirs: chdirs} = parsed.prefix;
        if (bin === "shopt" && args.includes("-s") && args.includes("lastpipe")) lastpipe = true;
        const executable = parsed.words[parsed.words.length - args.length - 1];
        if (bin && executable?.hasExpansion) throw Error("无法确定 shell 命令名");
        const name = bin && parsed.words.find(word => !word.isEnvAssign)?.value === bin ? bin : undefined;
        if (name) namedCalls.set(invocation, name);
        const definitions = name ? functions.get(name) : undefined;
        const script = definitions ? null : shellScript(invocation);
        if (script) {
          if (++depth > nestedShellLimit) throw Error("shell 脚本嵌套超过安全检查上限");
          const innerDirs = dirs.map(dir => chdirs.reduce<Directory>((value, next) =>
            !/[$`]/.test(next) && (value || isAbsolute(next))
              ? canonicalizeOsPath(value ?? "/", next) ?? resolve(value ?? "/", next) : null, dir));
          const shellSettings = new Set([...settings, ...connectionAssignments(parsed.words)]);
          const inner = inspect(shellSource(script.text), innerDirs, stdin, shellSettings);
          depth--;
          flow = script.inline ? inner : outcomes(dirs);
        } else if (definitions) {
          invocation.functionInvocation = true;
          const bound = new Set<FunctionSummary>();
          const effects = definitions.map(definition => {
            bindFunctionContext(definition, invocation, bound);
            if (dirs.every(dir => definition.entry.includes(dir))) return definition.exit;
            for (const call of definition.calls ?? []) call.cwds = union(call.cwds, [null]);
            return definition.exit.pass.every(dir => definition.entry.includes(dir)) &&
              definition.exit.fail.every(dir => definition.entry.includes(dir)) ? outcomes(dirs) : outcomes([null]);
          });
          flow = {pass: union(dirs, ...effects.map(effect => effect.pass)),
            fail: union(dirs, ...effects.map(effect => effect.fail))};
        } else if (bin === "cd") {
          if (parsed.words.some(word => word.hasExpansion)) flow = {pass: [null], fail: dirs};
          else {
            const pass: Directories = [], fail: Directories = [];
            for (const dir of dirs) {
              const target = dir && resolveCdTarget(dir, null, [
                ...parsed.words.filter(w => w.isEnvAssign), {value: "cd", isEnvAssign: false},
                ...args.map(value => ({value, isEnvAssign: false})),
              ]);
              // A currently missing directory might be created by an earlier command.
              const literal = args.length === 1 && !args[0].startsWith("-") && !process.env.CDPATH;
              if (target) {
                pass.push(target);
                if (redirs.length) fail.push(dir);
              } else {
                pass.push(literal && (dir || isAbsolute(args[0])) ? resolve(dir ?? "/", args[0]) : null);
                fail.push(dir);
              }
            }
            flow = {pass: union(pass), fail: union(fail)};
          }
        } else if (bin === "pushd" || bin === "popd") flow = {pass: [null], fail: dirs};
        else flow = outcomes(dirs);
      } else {
        if (redirs.length) {
          const words: ShellWord[] = [];
          // Compound command redirects run in the directory of the compound command itself.
          const starts = redirs.map((_, i) => node.redirs[i].start);
          const start = Math.min(...starts), end = Math.max(...node.redirs.map(redirectEnd));
          const raw = source.source({type: "Redirect", start, end});
          commands.push({raw, words, prefix: unwrapShellPrefix([]), cwds: dirs, redirs, stdin, inheritedDbSettings: [...settings]});
        }
        flow = compound(cmd, dirs, stdin);
      }
      if (node.background || node.coprocess) return outcomes(dirs);
      return node.negated ? {pass: flow.fail, fail: flow.pass} : flow;
    }

    function compound(node: Command, dirs: Directories, stdin: Input): Flow {
      switch (node.type) {
        case "BinaryCmd": {
          if (!node.x || !node.y) throw Error("shell 二元表达式缺少操作数");
          const before = commands.length;
          if (node.op === Bin.Pipe || node.op === Bin.PipeAll) {
            isolated(() => statement(node.x!, dirs, stdin));
            const producer = node.x.cmd?.type === "CallExpr" && commands.length === before + 1 ? commands[before] : undefined;
            const input: Input = {pipeline: true, producer};
            if (lastpipe) {
              const right = statement(node.y, dirs, input);
              return {pass: union(dirs, right.pass), fail: union(dirs, right.fail)};
            }
            isolated(() => statement(node.y!, dirs, input));
            return outcomes(dirs);
          }
          const left = statement(node.x, dirs, stdin);
          const isAnd = node.op === Bin.AndStmt;
          const right = statement(node.y, isAnd ? left.pass : left.fail, stdin);
          return isAnd ? {pass: right.pass, fail: union(left.fail, right.fail)} :
            {pass: union(left.pass, right.pass), fail: right.fail};
        }
        case "Block": return statements(node.stmts, dirs, stdin);
        case "Subshell":
          isolated(() => statements(node.stmts, dirs, stdin));
          return outcomes(dirs);
        case "IfClause": {
          const condition = statements(node.cond, dirs, stdin);
          const yes = statements(node.then, condition.pass, stdin);
          const no = node.else ? compound(node.else, condition.fail, stdin) : {pass: condition.fail, fail: []};
          return {pass: union(yes.pass, no.pass), fail: union(yes.fail, no.fail)};
        }
        case "ForClause":
        case "WhileClause": {
          const before = commands.length;
          if (node.type === "ForClause") expansions(node.loop, dirs, stdin);
          const condition = node.type === "WhileClause" ? statements(node.cond, dirs, stdin) : outcomes(dirs);
          const body = statements(node.do, node.type === "WhileClause" && node.until ? condition.fail : condition.pass, stdin);
          const end = union(possible(condition), possible(body));
          if (end.some(dir => !dirs.includes(dir))) {
            // Repeated relative directory changes can depend on the iteration count.
            for (const call of commands.slice(before)) call.cwds = union(call.cwds, [null]);
            return outcomes([null, ...end]);
          }
          return outcomes(end);
        }
        case "CaseClause": {
          expansions(node.word, dirs, stdin);
          let previous: Directories = [];
          const end = node.items.map(item => {
            const input = union(dirs, previous);
            expansions(item.patterns, input, stdin);
            const result = possible(statements(item.stmts, input, stdin));
            previous = item.op === Case.Break ? [] : result;
            return result;
          });
          return outcomes(union(dirs, ...end));
        }
        case "FuncDecl": {
          if (!node.body || !node.name) return outcomes(dirs);
          const before = commands.length;
          const definition: FunctionSummary = {entry: dirs, exit: outcomes(dirs), calls: null, inputs: new Set()};
          const name = node.name.value;
          functions.set(name, [...functions.get(name) ?? [], definition]);
          isolated(() => { definition.exit = statement(node.body!, dirs, {functionInputs: definition.inputs}); });
          definition.calls = commands.slice(before);
          return outcomes(dirs);
        }
        case "DeclClause":
          expansions(node.args, dirs, stdin);
          expansions(node.assigns, dirs, stdin);
          if (node.variant?.value === "export") rememberDbSettings(node.args.map(arg => shellAssignment(arg, source)));
          return outcomes(dirs);
        case "TimeClause": return node.stmt ? statement(node.stmt, dirs, stdin) : outcomes(dirs);
        case "CoprocClause":
          expansions(node.name, dirs, stdin);
          if (node.stmt) isolated(() => statement(node.stmt!, dirs, stdin));
          return outcomes(dirs);
        default:
          expansions(node, dirs, stdin);
          return outcomes(dirs);
      }
    }

    return statements(source.ast.stmts, cwds, input);
  }

  if (text.includes("\0")) throw Error("shell 命令包含 NUL");
  inspect(shellSource(text), [cwd], {});
  return commands.flatMap(call => {
    if (!call.stdin.functionInputs) {
      if (call.readsScriptFromStdin && staticStdin(call) === null) call.uncertainScript = true;
      return [call];
    }
    return callInputs(call.stdin).map(input => {
      const redirected = input.redirect || input.pipeline || input.unknown;
      return {
        ...call, stdin: redirected ? {...input, indirect: true} : input,
        uncertainScript: call.uncertainScript || !!(redirected && call.readsScriptFromStdin),
      };
    });
  });
}
