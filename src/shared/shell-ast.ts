import { BinCmdOperator as Bin, CaseOperator as Case, ParExpOperator as Param, ProcOperator as Proc, RedirOperator as Redir,
  type Assign, type BaseNode, type CallExpr, type Command, type ParamExp, type Redirect, type Stmt } from "sh-syntax/sync";
import { parseEnvSplitString, resolveCdTarget, unwrapShellPrefix } from "./shell-command";
import { callWords, redirectEnd, shellAssignment, shellSource, shellWord, statementSource, type ShellSource, type ShellWord } from "./shell-words";
import { canonicalizeOsPath } from "./path";
import { isAbsolute, resolve } from "node:path";

type Directory = string | null;
type DbValues = ReadonlySet<string>;
type ConnectionSettings = ReadonlyMap<string, DbValues>;
type FunctionBody = {node: Stmt; source: ShellSource};
type ShellFunctions = ReadonlyMap<string, ReadonlySet<FunctionBody | null>>;
type Context = {
  cwd: Directory;
  previousCwd: Directory;
  db: ConnectionSettings;
  functions: ShellFunctions;
  localDb?: ReadonlyMap<string, boolean>;
  lastpipe: boolean;
};
type Flow = {pass: Context | null; fail: Context | null; early?: Context | null};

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

function projectCommand(cmd: CallExpr | null, source: ShellSource) {
  const original = cmd ? callWords(cmd, source) : [];
  return {...invocationWords(original), actual: cmd?.args.length ? original[cmd.assigns.length].value : undefined};
}

function executesBuiltin(actual: string | undefined, bin: string | undefined) {
  return actual === bin || actual === "command" || actual === "builtin";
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
const maxSteps = 16_384;
const maxScriptBytes = 1_048_576;
const maxDbValues = 64;
const unknown = "${?}";
const dbKeys = new Set(["PGHOST", "PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "MYSQL_HOST", "CLICKHOUSE_HOST",
  "PSQLRC", "USQLRC", "MYSQL_HOME", "MYSQL_GROUP_SUFFIX", "MYSQL_TEST_LOGIN_FILE"]);
const unset: DbValues = new Set([""]);
const noInput: Input = {};
const outcomes = (state: Context): Flow => ({pass: state, fail: state});

function dbValues(db: ConnectionSettings, key: string): DbValues {
  return db.get(key) ?? unset;
}

function unionValues(left: DbValues, right: DbValues): DbValues {
  if (left === right) return left;
  const values = new Set([...left, ...right]);
  return values.size <= maxDbValues ? values : new Set([unknown]);
}

function updateDb(db: ConnectionSettings, value: (key: string) => DbValues | undefined): ConnectionSettings {
  const next = new Map(db);
  for (const key of dbKeys) {
    const setting = value(key);
    if (!setting) continue;
    if (setting.size === 1 && setting.has("")) next.delete(key);
    else next.set(key, setting);
  }
  return next;
}

function join(left: Context, right: Context): Context {
  if (left === right) return left;
  const functions = new Map(left.functions);
  for (const name of new Set([...left.functions.keys(), ...right.functions.keys()])) {
    const a = left.functions.get(name), b = right.functions.get(name);
    if (a !== b) functions.set(name, new Set([...(a ?? [null]), ...(b ?? [null])]));
  }
  const localDb = left.localDb && right.localDb ? new Map<string, boolean>() : undefined;
  if (localDb) {
    for (const key of new Set([...left.localDb!.keys(), ...right.localDb!.keys()]))
      localDb.set(key, left.localDb!.get(key) === true && right.localDb!.get(key) === true);
  }
  return {
    cwd: left.cwd === right.cwd ? left.cwd : null,
    previousCwd: left.previousCwd === right.previousCwd ? left.previousCwd : null,
    db: updateDb(left.db, key => unionValues(dbValues(left.db, key), dbValues(right.db, key))),
    functions,
    localDb,
    lastpipe: left.lastpipe || right.lastpipe,
  };
}

function merge(left: Context | null, right: Context | null): Context | null {
  return left && right ? join(left, right) : left ?? right;
}

function mergeFlow(left: Flow, right: Flow): Flow {
  return {pass: merge(left.pass, right.pass), fail: merge(left.fail, right.fail),
    early: merge(left.early ?? null, right.early ?? null)};
}

function possible(flow: Flow, initial: Context): Context {
  return merge(merge(flow.pass, flow.fail), flow.early ?? null) ?? initial;
}

function assignmentSettings(assigns: Assign[], source: ShellSource, includeNaked = false): ConnectionSettings {
  const values = new Map<string, DbValues>();
  for (const node of assigns) {
    const key = node.name?.value;
    if (!key || !dbKeys.has(key) || node.naked && !includeNaked) continue;
    const word = shellAssignment(node, source);
    values.set(key, new Set([word.hasExpansion ? unknown : node.naked ? "" : word.value.slice(key.length + 1)]));
  }
  return values;
}

function delegatedInput(input: Input): Input {
  return input.redirect && !input.indirect ? {...input, indirect: true} : input;
}

function changeDirectory(state: Context, words: ShellWord[], args: string[], withRedirects: boolean): Flow {
  const changed = (cwd: Directory) => ({...state, cwd, previousCwd: state.cwd});
  if (words.some(word => word.hasExpansion)) return {pass: changed(null), fail: state};
  const target = resolveCdTarget(state.cwd, state.previousCwd, [
    ...words.filter(word => word.isEnvAssign), {value: "cd", isEnvAssign: false},
    ...args.map(value => ({value, isEnvAssign: false})),
  ]);
  if (target) return {pass: changed(target), fail: withRedirects ? state : null};
  // Earlier commands can create a directory that does not exist during inspection.
  const literal = args.length === 1 && !args[0].startsWith("-") && !process.env.CDPATH;
  const candidate = literal && (state.cwd || isAbsolute(args[0])) ? resolve(state.cwd ?? "/", args[0]) : null;
  return {pass: changed(candidate), fail: state};
}

const projectedCalls = new WeakMap<ShellInvocation, {node: Stmt; source: ShellSource}>();
export function originalShellCall(invocation: ShellInvocation) {
  return projectedCalls.get(invocation);
}

export function inspectShell(text: string, cwd: string): ShellInvocation[] {
  const commands: ShellInvocation[] = [];
  const scripts = new Map<string, ShellSource>();
  const bodies = new WeakMap<Stmt, FunctionBody>();
  const definitions = new Map<FunctionBody, Context>();
  const invoked = new Set<FunctionBody>(), active = new Set<object>();
  let checkingDefinition = false, steps = 0, scriptBytes = 0;

  function step() {
    if (++steps > maxSteps) throw Error("shell 命令超过安全检查上限");
  }

  function scriptSource(script: string): ShellSource {
    const cached = scripts.get(script);
    if (cached) return cached;
    scriptBytes += Buffer.byteLength(script);
    if (scriptBytes > maxScriptBytes) throw Error("shell 脚本体积超过安全检查上限");
    const source = shellSource(script);
    scripts.set(script, source);
    return source;
  }

  function functionBody(node: Stmt, source: ShellSource): FunctionBody {
    let body = bodies.get(node);
    if (!body) {
      body = {node, source};
      bodies.set(node, body);
    }
    return body;
  }

  function scoped(key: object, run: () => Flow, state: Context): Flow {
    if (active.has(key)) {
      if (checkingDefinition) return outcomes(state);
      throw Error("无法确定递归 shell 调用上下文");
    }
    if (active.size >= nestedShellLimit) throw Error("shell 脚本嵌套超过安全检查上限");
    active.add(key);
    try { return run(); } finally { active.delete(key); }
  }

  function invoke(body: FunctionBody, state: Context, stdin: Input): Flow {
    invoked.add(body);
    return scoped(body, () => statement(body.node, body.source, state, stdin), state);
  }

  function statements(nodes: Stmt[], source: ShellSource, state: Context, stdin: Input): Flow {
    let flow: Flow = {pass: state, fail: null};
    for (const node of nodes) {
      const continuing = merge(flow.pass, flow.fail);
      const next = statement(node, source, continuing ?? flow.early ?? state, stdin);
      if (continuing) flow = {...next, early: merge(next.early ?? null, flow.early ?? null)};
    }
    return flow;
  }

  function expansions(node: unknown, source: ShellSource, state: Context, stdin: Input): Context {
    if (Array.isArray(node)) return node.reduce((next, item) => expansions(item, source, next, stdin), state);
    if (!node || typeof node !== "object") return state;
    const type = (node as {type?: string}).type;
    if (type === "CmdSubst" || type === "ProcSubst") {
      const substitution = node as {stmts: Stmt[]; tempFile?: boolean; replyVar?: boolean; op?: number};
      const input = substitution.op === Proc.CmdOut ? {unknown: true} as const : stdin;
      const flow = scoped(substitution, () => statements(substitution.stmts, source, state, input), state);
      return substitution.tempFile || substitution.replyVar ? possible(flow, state) : state;
    }
    const next = Object.values(node).reduce<Context>((next, item) => expansions(item, source, next, stdin), state);
    if (type === "ParamExp") {
      const key = dbParamAssignment(node as ParamExp);
      if (key) return {...next, db: updateDb(next.db, name => name === key
        ? unionValues(dbValues(next.db, key), new Set([unknown])) : undefined)};
    }
    if (type === "ArithmExp") return {...next, db: arithmeticDb(node as BaseNode, source, next.db)};
    return next;
  }

  function statement(node: Stmt, source: ShellSource, state: Context, inherited: Input): Flow {
    step();
    const {cmd, negated, background, coprocess} = node;
    const redirs = node.redirs.map(redir => projectRedirection(redir, source));
    const redirect = redirs.findLast(inputRedirection);
    let frame = state;
    for (const redir of node.redirs) frame = expansions([redir.word, redir.hdoc], source, frame, inherited);
    const stdin = redirect ? {redirect} : background || coprocess ? {unknown: true} as const : inherited;
    if (cmd && cmd.type !== "CallExpr" && redirs.length) {
      const start = node.redirs[0].start, end = redirectEnd(node.redirs.at(-1)!);
      commands.push({raw: source.text.slice(source.offset(start), source.offset(end)), words: [], prefix: unwrapShellPrefix([]),
        cwds: [state.cwd], redirs, stdin, inheritedDbSettings: []});
    }
    const flow = !cmd || cmd.type === "CallExpr" ? simple(node, source, frame, stdin, inherited, redirs) :
      compound(cmd, source, frame, stdin);
    if (background || coprocess) return outcomes(state);
    return negated ? {...flow, pass: flow.fail, fail: flow.pass} : flow;
  }

  function simple(node: Stmt, source: ShellSource, state: Context, stdin: Input, outerInput: Input, redirs: ShellRedirection[]): Flow {
    const cmd = node.cmd?.type === "CallExpr" ? node.cmd : null;
    state = expansions(cmd, source, state, outerInput);
    const {words, prefix, actual} = projectCommand(cmd, source);
    const {bin, args, dirs} = prefix;
    if (bin && words[words.length - args.length - 1]?.hasExpansion) throw Error("无法确定 shell 命令名");
    const envWords = words.slice(0, words.length - args.length - (bin ? 1 : 0));
    const db = updateDb(state.db, key => {
      const value = prefix.environmentOverride(key);
      if (value === undefined) return;
      const assigned = envWords.findLast(word => word.value.startsWith(key + "="));
      return new Set([assigned?.hasExpansion && assigned.value === key + "=" + value ? unknown : value]);
    });
    const invocation: ShellInvocation = {
      raw: statementSource(node, source), words, prefix, cwds: [state.cwd], redirs, stdin,
      inheritedDbSettings: [...db].flatMap(([key, values]) => [...values].map(value => key + "=" + value)),
    };
    commands.push(invocation);
    if (cmd) projectedCalls.set(invocation, {node, source});
    if (cmd && !cmd.args.length) {
      const assigned = assignmentSettings(cmd.assigns, source);
      return outcomes({...state, db: updateDb(state.db, key => assigned.get(key))});
    }
    const functions = actual === bin && bin ? state.functions.get(bin) : undefined;
    if (functions) {
      invocation.functionInvocation = true;
      let result: Flow = {pass: null, fail: null};
      for (const body of functions) {
        if (!body) continue;
        const flow = invoke(body, {...state, db, localDb: new Map()}, delegatedInput(stdin));
        const restore = (result: Context | null): Context | null => result && ({
          ...result,
          db: updateDb(result.db, key => {
            const local = result.localDb?.get(key);
            if (prefix.environmentOverride(key) !== undefined || local === true) return dbValues(state.db, key);
            if (local === false) return unionValues(dbValues(result.db, key), dbValues(state.db, key));
          }),
          localDb: state.localDb,
        });
        const early = restore(flow.early ?? null);
        result = mergeFlow(result, {pass: merge(restore(flow.pass), early), fail: merge(restore(flow.fail), early)});
      }
      if (!functions.has(null)) return result;
      return mergeFlow(result, builtin());
    }
    return builtin();

    function builtin(): Flow {
      const script = shellScript(invocation);
      if (script) {
        const dir = dirs.reduce<Directory>((value, next) =>
          !/[$`]/.test(next) && (value || isAbsolute(next))
            ? canonicalizeOsPath(value ?? "/", next) ?? resolve(value ?? "/", next) : null, state.cwd);
        const inline = script.inline && executesBuiltin(actual, bin);
        const frame: Context = inline ? {...state, db} :
          {cwd: dir, previousCwd: null, db, functions: new Map(), lastpipe: false};
        const nested = scriptSource(script.text);
        const flow = scoped(nested, () => statements(nested.ast.stmts, nested, frame, delegatedInput(stdin)), frame);
        return inline ? flow : outcomes(state);
      }
      if (!executesBuiltin(actual, bin)) return outcomes(state);
      if (["return", "exit", "break", "continue"].includes(bin ?? "")) return {...outcomes(state), early: state};
      const changes = builtinChanges(bin, args, words.some(word => word.hasExpansion));
      if (changes.dir === "cd") return changeDirectory(state, words, args, redirs.length > 0);
      if (changes.dir === "stack") return {pass: {...state, cwd: null, previousCwd: state.cwd}, fail: state};
      const functions = bin === "unset" && !args.includes("-v") ? new Map(state.functions) : null;
      if (functions) {
        for (const name of args) {
          if (args.includes("-f") || !dbKeys.has(name)) functions.set(name, new Set([...(functions.get(name) ?? []), null]));
        }
      }
      const dir = changes.dir === "source" ? {cwd: null, previousCwd: null} : {};
      return outcomes({...state, ...dir, db: updateDb(state.db, key => changes.db.get(key)),
        lastpipe: changes.lastpipe ?? state.lastpipe, functions: functions ?? state.functions});
    }
  }

  function declaration(node: Extract<Command, {type: "DeclClause"}>, source: ShellSource) {
    const variant = node.variant?.value;
    const args = [...node.args, ...node.assigns];
    const flags = args.filter(arg => !arg.name).map(arg => shellAssignment(arg, source).value);
    const local = variant === "local" || ["declare", "typeset"].includes(variant ?? "") &&
      !flags.some(flag => /^-[a-zA-Z]*g/.test(flag));
    if (flags.some(flag => /^-[a-zA-Z]*n/.test(flag)))
      return {settings: new Map([...dbKeys].map(key => [key, new Set([unknown])])), local};
    const settings = assignmentSettings(args, source, local);
    return {settings, local};
  }

  function compound(node: Command, source: ShellSource, state: Context, stdin: Input): Flow {
    switch (node.type) {
      case "BinaryCmd": {
        if (!node.x || !node.y) throw Error("shell 二元表达式缺少操作数");
        const before = commands.length;
        const first = statement(node.x, source, state, stdin);
        if (node.op === Bin.Pipe || node.op === Bin.PipeAll) {
          const producer = node.x.cmd?.type === "CallExpr" && commands.length === before + 1 ? commands[before] : undefined;
          const output = statement(node.y, source, state, {pipeline: true, producer});
          return state.lastpipe ? mergeFlow(output, outcomes(state)) : outcomes(state);
        }
        const and = node.op === Bin.AndStmt;
        const entry = and ? first.pass : first.fail;
        const second = statement(node.y, source, entry ?? state, stdin);
        if (!entry) return first;
        const early = merge(first.early ?? null, second.early ?? null);
        return and ? {pass: second.pass, fail: merge(first.fail, second.fail), early} :
          {pass: merge(first.pass, second.pass), fail: second.fail, early};
      }
      case "Block": return statements(node.stmts, source, state, stdin);
      case "Subshell":
        statements(node.stmts, source, state, stdin);
        return outcomes(state);
      case "IfClause": {
        const tested = statements(node.cond, source, state, stdin);
        const yes = statements(node.then, source, tested.pass ?? state, stdin);
        const no = node.else ? compound(node.else, source, tested.fail ?? state, stdin) : {pass: tested.fail, fail: null};
        const result = !tested.pass ? no : tested.fail ? mergeFlow(yes, no) : yes;
        return {...result, early: merge(tested.early ?? null, result.early ?? null)};
      }
      case "ForClause":
      case "WhileClause":
        return loop(node, source, state, stdin);
      case "CaseClause": {
        state = expansions(node.word, source, state, stdin);
        let fallthrough: Context | null = null;
        let end: Flow = {pass: state, fail: null};
        for (const item of node.items) {
          const input = expansions(item.patterns, source, merge(state, fallthrough)!, stdin);
          const result = statements(item.stmts, source, input, stdin);
          fallthrough = item.op === Case.Break ? null : merge(result.pass, result.fail);
          end = mergeFlow(end, result);
        }
        return end;
      }
      case "FuncDecl": {
        const name = node.name?.value;
        if (!node.body || !name) return outcomes(state);
        const body = functionBody(node.body, source);
        const functions = new Map(state.functions).set(name, new Set([body]));
        const next = {...state, functions};
        definitions.set(body, merge(definitions.get(body) ?? null, next)!);
        return outcomes(next);
      }
      case "DeclClause": {
        state = expansions([...node.args, ...node.assigns], source, state, stdin);
        const {settings, local} = declaration(node, source);
        const db = updateDb(state.db, key => settings.get(key));
        const localDb = state.localDb && local
          ? new Map([...state.localDb, ...[...settings.keys()].map(key => [key, true] as const)]) : state.localDb;
        return outcomes({...state, db, localDb});
      }
      case "TimeClause": return node.stmt ? statement(node.stmt, source, state, stdin) : outcomes(state);
      case "CoprocClause": {
        const named = expansions(node.name, source, state, stdin);
        if (node.stmt) statement(node.stmt, source, named, {unknown: true});
        return outcomes(state);
      }
      case "ArithmCmd":
      case "LetClause": {
        const next = expansions(node, source, state, stdin);
        return outcomes({...next, db: arithmeticDb(node, source, next.db)});
      }
      default: return outcomes(expansions(node, source, state, stdin));
    }
  }

  function loop(node: Extract<Command, {type: "ForClause" | "WhileClause"}>, source: ShellSource, state: Context, stdin: Input): Flow {
    const iteration = node.type === "ForClause" ? node.loop : null;
    const tested = node.type === "WhileClause" ? node.cond : [];
    const db = new Map(state.db);
    const functions = new Map(state.functions);
    const seen = new Set<object>(), calls = new Set<string>();
    const pipeTails: {node: Stmt; source: ShellSource}[] = [];
    let changesDirectory = false, changesLastpipe = false;

    function record(settings: ConnectionSettings) {
      for (const [key, values] of settings) db.set(key, unionValues(dbValues(db, key), values));
    }

    // A loop body can change fields before a later iteration enters it.
    // Collect those field writes once without executing the loop or enumerating its paths.
    function summarize(entry: unknown, file: ShellSource) {
      if (!entry || typeof entry !== "object" || seen.has(entry)) return;
      seen.add(entry);
      const type = (entry as {type?: string}).type;
      if (type === "Stmt") {
        step();
        const stmt = entry as Stmt;
        if (stmt.background || stmt.coprocess) return;
      }
      if (type === "ProcSubst" || type === "Subshell" || type === "CoprocClause") return;
      if (type === "CmdSubst" && !(entry as {tempFile?: boolean; replyVar?: boolean}).tempFile &&
          !(entry as {replyVar?: boolean}).replyVar) return;
      if (type === "BinaryCmd") {
        const proc = entry as Extract<Command, {type: "BinaryCmd"}>;
        if (proc.op === Bin.Pipe || proc.op === Bin.PipeAll) {
          if (proc.y) pipeTails.push({node: proc.y, source: file});
          return;
        }
      }
      if (type === "FuncDecl") {
        const {name, body} = entry as Extract<Command, {type: "FuncDecl"}>;
        if (name && body) {
          const plan = functionBody(body, file);
          functions.set(name.value, new Set([...(functions.get(name.value) ?? [null]), plan]));
          if (calls.has(name.value)) summarize(body, file);
        }
        return;
      }
      if (type === "DeclClause") record(declaration(entry as Extract<Command, {type: "DeclClause"}>, file).settings);
      if (type === "ParamExp") {
        const key = dbParamAssignment(entry as ParamExp);
        if (key) record(new Map([[key, new Set([unknown])]]));
      }
      if (type === "ArithmExp" || type === "ArithmCmd" || type === "LetClause" || type === "CStyleLoop")
        record(arithmeticDb(entry as BaseNode, file, new Map()));
      if (type === "CallExpr") {
        const call = entry as CallExpr;
        if (!call.args.length) record(assignmentSettings(call.assigns, file));
        else {
          const {words, prefix: {bin, args}, actual} = projectCommand(call, file);
          const dynamic = words.some(word => word.hasExpansion);
          if (actual === bin && bin) {
            calls.add(bin);
            for (const body of functions.get(bin) ?? []) if (body) summarize(body.node, body.source);
          }
          if (executesBuiltin(actual, bin)) {
            const changes = builtinChanges(bin, args, dynamic);
            changesDirectory ||= !!changes.dir;
            changesLastpipe ||= changes.lastpipe === true;
            record(changes.db);
            if (bin === "eval" && !dynamic) {
              const nested = scriptSource(args.join(" "));
              summarize(nested.ast.stmts, nested);
            }
          }
        }
      }
      for (const child of Object.values(entry)) summarize(child, file);
    }

    summarize([iteration, tested, node.do], source);
    if (state.lastpipe || changesLastpipe)
      for (const {node, source} of pipeTails) summarize(node, source);

    const frame: Context = {...state, db, functions, cwd: changesDirectory ? null : state.cwd,
      previousCwd: changesDirectory ? null : state.previousCwd, lastpipe: state.lastpipe || changesLastpipe};
    const header = expansions(iteration, source, frame, stdin);
    const condition = statements(tested, source, header, stdin);
    let entered = (node.type === "WhileClause" && node.until ? condition.fail : condition.pass) ?? header;
    if (iteration?.type === "WordIter") {
      const variable = iteration.name?.value;
      if (variable && dbKeys.has(variable)) {
        const items = iteration.items.map(word => shellWord(word, source));
        const values = iteration.inPos.line && node.type === "ForClause" && !node.select
          ? new Set(items.map(item => item.hasExpansion ? unknown : item.value)) : new Set([unknown]);
        entered = {...entered, db: updateDb(entered.db, key => key === variable && values.size
          ? values.size <= maxDbValues ? values : new Set([unknown]) : undefined)};
      }
    }
    const body = statements(node.do, source, entered, stdin);
    const exit = join(possible(condition, frame), possible(body, entered));
    return {...outcomes(exit), early: merge(condition.early ?? null, body.early ?? null)};
  }

  const db = updateDb(new Map(), key => process.env[key] === undefined ? undefined : new Set([process.env[key]!]));
  const state: Context = {cwd, previousCwd: null, db, functions: new Map(), lastpipe: false};
  const source = scriptSource(text);
  scoped(source, () => statements(source.ast.stmts, source, state, noInput), state);
  checkingDefinition = true;
  for (const [body, frame] of definitions) if (!invoked.has(body)) invoke(body, frame, noInput);
  return commands;
}

function arithmeticDb(node: BaseNode, source: ShellSource, db: ConnectionSettings): ConnectionSettings {
  const text = source.source(node);
  return updateDb(db, key => text.includes(key) ? new Set([unknown]) : undefined);
}

function dbParamAssignment({param, exp}: ParamExp): string | undefined {
  if (param && dbKeys.has(param.value) && (exp?.op === Param.AssignUnset || exp?.op === Param.AssignUnsetOrNull))
    return param.value;
}

function builtinChanges(bin: string | undefined, args: string[], dynamic: boolean) {
  const db = new Map<string, DbValues>();
  const unsetVariable = bin === "unset" && !args.includes("-f");
  const mayAssign = ["read", "readarray", "mapfile", "getopts"].includes(bin ?? "") ||
    bin === "printf" && args[0] === "-v";
  const indirect = bin === "source" || bin === ".";
  if (unsetVariable || mayAssign || indirect) {
    for (const key of dbKeys) {
      if (indirect || dynamic || args.includes(key))
        db.set(key, new Set([unsetVariable && !dynamic ? "" : unknown]));
    }
  }
  const dir = indirect ? "source" : bin === "cd" ? "cd" : bin === "pushd" || bin === "popd" ? "stack" : undefined;
  const lastpipe = bin === "shopt" && args.includes("lastpipe") && (args.includes("-s") || args.includes("-u"))
    ? args.includes("-s") : undefined;
  return {db, dir, lastpipe};
}
