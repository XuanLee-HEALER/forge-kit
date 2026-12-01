import { BinCmdOperator as Bin, CaseOperator as Case, RedirOperator as Redir, type BaseNode, type Command, type Redirect, type Stmt } from "sh-syntax/sync";
import { parseEnvSplitString, resolveCdTarget, unwrapShellPrefix } from "./shell-command";
import { redirectEnd, shellAssignment, shellSource, shellWord, statementSource, type ShellSource, type ShellWord } from "./shell-words";
import { canonicalizeOsPath } from "./path";
import { isAbsolute, resolve } from "node:path";

type Directory = string | null;
type ConnectionSettings = ReadonlyMap<string, string>;
type FunctionPlan = (state: Context, stdin: Input, outerInput?: Input) => Flow;
type Context = {
  cwd: Directory;
  previousCwd: Directory;
  db: ConnectionSettings;
  functions: ReadonlyMap<string, FunctionPlan>;
  localDb?: ReadonlySet<string>;
  lastpipe: boolean;
};
type Flow = {pass: Context[]; fail: Context[]};
function sameMap<T>(left: ReadonlyMap<string, T>, right: ReadonlyMap<string, T>): boolean {
  return left === right || left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
}

function sameContext(state: Context, other: Context): boolean {
  return state === other || state.cwd === other.cwd && state.previousCwd === other.previousCwd &&
    state.lastpipe === other.lastpipe && sameMap(state.db, other.db) && sameMap(state.functions, other.functions) &&
    (state.localDb === other.localDb || state.localDb?.size === other.localDb?.size &&
      !!state.localDb && [...state.localDb].every(key => other.localDb?.has(key)));
}

function union(...values: Context[][]): Context[] {
  const unique: Context[] = [];
  for (const state of new Set(values.flat())) {
    if (!unique.some(other => sameContext(state, other))) unique.push(state);
  }
  return unique;
}
const outcomes = (state: Context): Flow => ({pass: [state], fail: [state]});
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
  unknown?: true;
  indirect?: true;
};

export type ShellInvocation = {
  raw: string;
  words: ShellWord[];
  prefix: ReturnType<typeof unwrapShellPrefix>;
  cwds: Directory[];
  redirs: ShellRedirection[];
  stdin: Input;
  inheritedDbSettings: string[];
  uncertainScript?: boolean;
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
    const text = staticStdin(invocation);
    if (typeof text === "string") return {text, inline: false};
    if (text === null) invocation.uncertainScript = true;
  }
  return null;
}

const nestedShellLimit = 24;
const maxContexts = 64;
const maxSteps = 16_384;
const dbKeys = ["PGHOST", "PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "MYSQL_HOST", "CLICKHOUSE_HOST"];
const noInput: Input = {};

function updateDb(db: ConnectionSettings, value: (key: string) => string | undefined): ConnectionSettings {
  const next = new Map(db);
  for (const key of dbKeys) {
    const setting = value(key);
    if (setting === "") next.delete(key);
    else if (setting !== undefined) next.set(key, setting);
  }
  return sameMap(next, db) ? db : next;
}

function assignmentValues(words: ShellWord[]) {
  const values = new Map<string, string>();
  for (const {value, isEnvAssign} of words) {
    if (!isEnvAssign) continue;
    const i = value.indexOf("=");
    values.set(value.slice(0, i), value.slice(i + 1));
  }
  return (key: string) => values.get(key);
}

function delegatedInput(input: Input): Input {
  return input.redirect && !input.indirect ? {...input, indirect: true} : input;
}

function changeDirectory(state: Context, words: ShellWord[], args: string[], withRedirects: boolean): Flow {
  if (words.some(word => word.hasExpansion))
    return {pass: [{...state, cwd: null, previousCwd: state.cwd}], fail: [state]};
  const target = state.cwd && resolveCdTarget(state.cwd, state.previousCwd, [
    ...words.filter(word => word.isEnvAssign), {value: "cd", isEnvAssign: false},
    ...args.map(value => ({value, isEnvAssign: false})),
  ]);
  if (target) return {
    pass: [{...state, cwd: target, previousCwd: state.cwd}], fail: withRedirects ? [state] : [],
  };

  // Earlier commands may have created a statically named directory.
  const literal = args.length === 1 && !args[0].startsWith("-") && !process.env.CDPATH;
  const candidate = literal && (state.cwd || isAbsolute(args[0])) ? resolve(state.cwd ?? "/", args[0]) : null;
  return {pass: [{...state, cwd: candidate, previousCwd: state.cwd}], fail: [state]};
}

export function inspectShell(text: string, cwd: string): ShellInvocation[] {
  const commands: ShellInvocation[] = [];
  const scripts = new Map<string, FunctionPlan>();
  const definitions = new Map<FunctionPlan, Context>();
  const invoked = new Set<FunctionPlan>(), active = new Set<FunctionPlan>();
  let checkingDefinition = false, steps = 0;

  function evaluate(plan: FunctionPlan, states: Context[], stdin: Input): Flow {
    if (states.length > maxContexts) throw Error("无法确定所有可达的 shell 调用上下文");
    const pass: Context[] = [], fail: Context[] = [];
    for (const state of states) {
      const result = plan(state, stdin);
      pass.push(...result.pass);
      fail.push(...result.fail);
    }
    return {pass: union(pass), fail: union(fail)};
  }

  function invoke(body: FunctionPlan, state: Context, stdin: Input): Flow {
    if (active.has(body)) {
      if (checkingDefinition) return outcomes(state);
      throw Error("无法确定递归 shell 调用上下文");
    }
    if (active.size >= nestedShellLimit) throw Error("shell 脚本嵌套超过安全检查上限");
    invoked.add(body);
    active.add(body);
    try { return body(state, stdin); } finally { active.delete(body); }
  }

  // Compile each Bash AST once. Functions reuse their plan with the concrete context at each call site.
  function compile(source: ShellSource): FunctionPlan {
    function statements(nodes: Stmt[]): FunctionPlan {
      const plans = nodes.map(statement);
      return (state, stdin) => {
        let flow: Flow = {pass: [state], fail: []};
        for (const plan of plans) flow = evaluate(plan, possible(flow), stdin);
        return flow;
      };
    }

    function expansions(node: unknown): FunctionPlan[] {
      if (Array.isArray(node)) return node.flatMap(expansions);
      if (!node || typeof node !== "object") return [];
      const entry = node as BaseNode;
      if (entry.type === "CmdSubst" || entry.type === "ProcSubst")
        return [statements((node as {stmts: Stmt[]}).stmts)];
      return Object.values(node).flatMap(expansions);
    }

    function statement(node: Stmt): FunctionPlan {
      const {cmd, negated, background, coprocess} = node;
      const redirs = node.redirs.map(redir => projectRedirection(redir, source));
      const redirect = redirs.findLast(inputRedirection);
      const redirected = redirect && {redirect};
      const redirExpansions = node.redirs.flatMap(redir => [...expansions(redir.word), ...expansions(redir.hdoc)]);
      const plan = !cmd || cmd.type === "CallExpr" ? simple(node, redirs) : compound(cmd);
      const starts = node.redirs.map(redir => redir.start);
      const ends = node.redirs.map(redirectEnd);
      const compoundRedirect = cmd && cmd.type !== "CallExpr" && redirs.length
        ? source.source({type: "Redirect", start: Math.min(...starts), end: Math.max(...ends)}) : null;
      return (state, inherited) => {
        if (++steps > maxSteps) throw Error("shell 命令超过安全检查上限");
        for (const expansion of redirExpansions) expansion(state, inherited);
        const stdin = redirected || inherited;
        if (compoundRedirect) {
          commands.push({raw: compoundRedirect, words: [], prefix: unwrapShellPrefix([]), cwds: [state.cwd],
            redirs, stdin, inheritedDbSettings: []});
        }
        const flow = plan(state, stdin, inherited);
        if (background || coprocess) return outcomes(state);
        return negated ? {pass: flow.fail, fail: flow.pass} : flow;
      };
    }

    function simple(node: Stmt, redirs: ShellRedirection[]): FunctionPlan {
      const cmd = node.cmd?.type === "CallExpr" ? node.cmd : null;
      const argv = cmd?.args.map(arg => shellWord(arg, source)) ?? [];
      const assigns = cmd?.assigns.map(assign => shellAssignment(assign, source)) ?? [];
      const {words, prefix} = invocationWords([...assigns, ...argv]);
      const {bin, args, dirs} = prefix;
      const executable = words[words.length - args.length - 1];
      const name = argv[0]?.value === bin ? bin : undefined;
      const nested = expansions(cmd);
      const raw = statementSource(node, source);
      return (state, stdin, outerInput = stdin) => {
        for (const expansion of nested) expansion(state, outerInput);
        if (bin && executable?.hasExpansion) throw Error("无法确定 shell 命令名");
        const db = updateDb(state.db, prefix.environmentOverride);
        const invocation: ShellInvocation = {raw, words, prefix, cwds: [state.cwd], redirs, stdin,
          inheritedDbSettings: [...db].map(([key, value]) => key + "=" + value)};
        commands.push(invocation);
        if (cmd && !argv.length) {
          const changed = updateDb(state.db, assignmentValues(assigns));
          return outcomes(changed === state.db ? state : {...state, db: changed});
        }
        const body = name && state.functions.get(name);
        if (body) {
          invocation.functionInvocation = true;
          const flow = invoke(body, {...state, db, localDb: new Set()}, delegatedInput(stdin));
          // Prefix assignments are temporary even when a function changes its caller's directory.
          const restore = (result: Context) => {
            const restored = updateDb(result.db, key => prefix.environmentOverride(key) !== undefined || result.localDb?.has(key)
              ? state.db.get(key) ?? "" : undefined);
            return {...result, db: restored, localDb: state.localDb};
          };
          return {pass: flow.pass.map(restore), fail: flow.fail.map(restore)};
        }
        const script = shellScript(invocation);
        if (script) {
          const dir = dirs.reduce<Directory>((value, next) =>
            !/[$`]/.test(next) && (value || isAbsolute(next))
              ? canonicalizeOsPath(value ?? "/", next) ?? resolve(value ?? "/", next) : null, state.cwd);
          const frame = script.inline ? {...state, db} :
            {cwd: dir, previousCwd: null, db, functions: new Map(), lastpipe: false};
          const flow = invoke(scriptPlan(script.text), frame, delegatedInput(stdin));
          return script.inline ? flow : outcomes(state);
        }
        if (bin === "cd") return changeDirectory(state, words, args, redirs.length > 0);
        if (bin === "pushd" || bin === "popd") return {pass: [{...state, cwd: null, previousCwd: state.cwd}], fail: [state]};
        if (bin === "shopt" && args.includes("lastpipe") && (args.includes("-s") || args.includes("-u")))
          return outcomes({...state, lastpipe: args.includes("-s")});
        if (bin === "unset" && !args.includes("-f")) {
          const cleared = updateDb(state.db, key => args.includes(key) ? "" : undefined);
          if (cleared !== state.db) return outcomes({...state, db: cleared});
        }
        return outcomes(state);
      };
    }

    function compound(node: Command): FunctionPlan {
      switch (node.type) {
        case "BinaryCmd": {
          if (!node.x || !node.y) throw Error("shell 二元表达式缺少操作数");
          const left = statement(node.x), right = statement(node.y);
          if (node.op === Bin.Pipe || node.op === Bin.PipeAll) return (state, stdin) => {
            const before = commands.length;
            left(state, stdin);
            const producer = node.x?.cmd?.type === "CallExpr" && commands.length === before + 1
              ? commands[before] : undefined;
            const output = right(state, {pipeline: true, producer});
            return state.lastpipe ? output : outcomes(state);
          };
          const isAnd = node.op === Bin.AndStmt;
          return (state, stdin) => {
            const first = left(state, stdin);
            const second = evaluate(right, isAnd ? first.pass : first.fail, stdin);
            return isAnd ? {pass: second.pass, fail: union(first.fail, second.fail)} :
              {pass: union(first.pass, second.pass), fail: second.fail};
          };
        }
        case "Block": return statements(node.stmts);
        case "Subshell": {
          const body = statements(node.stmts);
          return (state, stdin) => { body(state, stdin); return outcomes(state); };
        }
        case "IfClause": {
          const condition = statements(node.cond), then = statements(node.then);
          const other = node.else ? compound(node.else) : null;
          return (state, stdin) => {
            const tested = condition(state, stdin);
            const yes = evaluate(then, tested.pass, stdin);
            const no = other ? evaluate(other, tested.fail, stdin) : {pass: tested.fail, fail: []};
            return {pass: union(yes.pass, no.pass), fail: union(yes.fail, no.fail)};
          };
        }
        case "ForClause":
        case "WhileClause": {
          const loop = node.type === "ForClause" ? node.loop : null;
          const wordLoop = loop?.type === "WordIter" ? loop : null;
          const arithmetic = loop?.type === "CStyleLoop" ? loop : null;
          const initialization = expansions(arithmetic ? arithmetic.init : loop);
          const conditionExpansions = expansions(arithmetic?.cond);
          const stepExpansions = expansions(arithmetic?.post);
          const condition = node.type === "WhileClause" ? statements(node.cond) : outcomes;
          const body = statements(node.do);
          const until = node.type === "WhileClause" && node.until;
          const variable = wordLoop?.name?.value;
          const finiteItems = wordLoop?.inPos.line && node.type === "ForClause" && !node.select
            ? wordLoop.items.map(item => shellWord(item, source)) : null;
          function iterationStart(state: Context, item: string): Context {
            if (!variable || !dbKeys.includes(variable)) return state;
            const db = updateDb(state.db, key => key === variable ? item : undefined);
            return db === state.db ? state : {...state, db};
          }
          return (state, stdin) => {
            for (const plan of initialization) plan(state, stdin);
            let exits = [state], heads = [state];
            if (finiteItems && finiteItems.every(item => !item.hasExpansion)) {
              for (const item of finiteItems) {
                heads = possible(evaluate(body, union(heads.map(head => iterationStart(head, item.value))), stdin));
                exits = union(exits, heads);
                if (exits.length > maxContexts) throw Error("无法确定所有可达的 shell 循环上下文");
              }
            } else {
              const seen: Context[] = [];
              while (heads.length) {
                seen.push(...heads);
                if (seen.length > maxContexts) throw Error("无法确定所有可达的 shell 循环上下文");
                for (const plan of conditionExpansions) evaluate(plan, heads, stdin);
                const tested = evaluate(condition, heads, stdin);
                const entered = (until ? tested.fail : tested.pass).map(head => iterationStart(head, "${?}"));
                const continued = possible(evaluate(body, union(entered), stdin));
                for (const plan of stepExpansions) evaluate(plan, continued, stdin);
                // A loop may exit through its condition or a branch in its body.
                exits = union(exits, possible(tested), continued);
                if (exits.length > maxContexts) throw Error("无法确定所有可达的 shell 循环上下文");
                heads = continued.filter(head => !seen.some(previous => sameContext(head, previous)));
              }
            }
            return {pass: exits, fail: exits};
          };
        }
        case "CaseClause": {
          const word = expansions(node.word);
          const options = node.items.map(item => ({
            patterns: expansions(item.patterns), body: statements(item.stmts), op: item.op,
          }));
          return (state, stdin) => {
            for (const expansion of word) expansion(state, stdin);
            let previous: Context[] = [];
            const end = options.map(option => {
              const inputs = union([state], previous);
              for (const pattern of option.patterns) evaluate(pattern, inputs, stdin);
              const result = possible(evaluate(option.body, inputs, stdin));
              previous = option.op === Case.Break ? [] : result;
              return result;
            });
            return {pass: union([state], ...end), fail: [state]};
          };
        }
        case "FuncDecl": {
          const name = node.name?.value;
          if (!node.body || !name) return outcomes;
          const body = statement(node.body);
          return (state) => {
            const functions = new Map(state.functions);
            functions.set(name, body);
            const next = {...state, functions};
            if (!definitions.has(body)) definitions.set(body, next);
            return outcomes(next);
          };
        }
        case "DeclClause": {
          const nested = [...expansions(node.args), ...expansions(node.assigns)];
          const variant = node.variant?.value;
          const declarations = node.args.map(arg => shellAssignment(arg, source));
          const canSetDb = variant === "export" || variant === "local" || variant === "declare" || variant === "typeset";
          const assignment = canSetDb ? assignmentValues(declarations) : () => undefined;
          const isLocal = variant === "local" || (variant === "declare" || variant === "typeset") &&
            !declarations.some(word => /^-[a-zA-Z]*g/.test(word.value));
          return (state, stdin) => {
            for (const expansion of nested) expansion(state, stdin);
            const db = updateDb(state.db, assignment);
            const local = state.localDb && isLocal
              ? new Set([...state.localDb, ...dbKeys.filter(key => assignment(key) !== undefined)]) : state.localDb;
            return outcomes(db === state.db && local === state.localDb ? state : {...state, db, localDb: local});
          };
        }
        case "TimeClause": return node.stmt ? statement(node.stmt) : outcomes;
        case "CoprocClause": {
          const names = expansions(node.name);
          const body = node.stmt && statement(node.stmt);
          return (state, stdin) => {
            for (const name of names) name(state, stdin);
            if (body) body(state, stdin);
            return outcomes(state);
          };
        }
        default: {
          const nested = expansions(node);
          return (state, stdin) => {
            for (const expansion of nested) expansion(state, stdin);
            return outcomes(state);
          };
        }
      }
    }

    return statements(source.ast.stmts);
  }

  function scriptPlan(script: string): FunctionPlan {
    const cached = scripts.get(script);
    if (cached) return cached;
    if (script.includes("\0")) throw Error("shell 命令包含 NUL");
    const plan = compile(shellSource(script));
    scripts.set(script, plan);
    return plan;
  }

  const db = updateDb(new Map(), key => process.env[key]);
  invoke(scriptPlan(text), {cwd, previousCwd: null, db, functions: new Map(), lastpipe: false}, noInput);
  // Uncalled bodies still receive static checks without creating a second context for called bodies.
  checkingDefinition = true;
  for (const [body, state] of definitions) if (!invoked.has(body)) invoke(body, state, noInput);
  return commands;
}
