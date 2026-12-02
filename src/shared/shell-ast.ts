import { BinCmdOperator as Bin, ProcOperator as Proc, CaseOperator as Case, ParExpOperator as Param, RedirOperator as Redir,
  type Assign, type BaseNode, type Command, type ParamExp, type Redirect, type Stmt } from "sh-syntax/sync";
import { parseEnvSplitString, resolveCdTarget, unwrapShellPrefix } from "./shell-command";
import { callWords, redirectEnd, shellAssignment, shellSource, shellWord, statementSource, type ShellSource, type ShellWord } from "./shell-words";
import { canonicalizeOsPath } from "./path";
import { isAbsolute, resolve } from "node:path";

type Directory = string | null;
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

function projectRedirection(redir: Redirect, source: ShellSource): ShellRedirection {
  const {op} = redir;
  const target = redir.word ? shellWord(redir.word, source) : undefined;
  const quotedDelimiter = redir.word?.parts.some(part => part.type !== "Lit" || part.value.includes("\\"));
  const heredoc = redir.hdoc ? shellWord(redir.hdoc, source, quotedDelimiter ? "literal" : "heredoc") : undefined;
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

const nestedShellLimit = 24;
const unknown = "${?}";
const keys = ["PGHOST", "PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "MYSQL_HOST", "CLICKHOUSE_HOST",
  "PSQLRC", "USQLRC", "MYSQL_HOME", "MYSQL_GROUP_SUFFIX", "MYSQL_TEST_LOGIN_FILE"];
type Scope = {
  cwd: Directory;
  previous: Directory;
  db: Map<string, string[]>;
  funcs: Map<string, Set<Stmt | null>>;
  local?: Map<string, boolean>;
  returned?: boolean;
  exiting?: boolean;
  loopExit?: number;
  lastpipe?: boolean;
};
const copy = (s: Scope): Scope => ({...s, db: new Map(s.db), funcs: new Map(s.funcs), local: s.local && new Map(s.local)});
const isolate = (s: Scope): Scope => ({...copy(s), returned: false, exiting: false, loopExit: 0});
const transferring = (s: Scope) => s.returned || s.exiting || s.loopExit;
const setting = (s: Scope, key: string) => s.db.get(key) ?? [""];
function possible(a: string[], b: string[]) {
  const values = [...new Set([...a, ...b])];
  return values.length > 64 ? [unknown] : values;
}
function merge(a: Scope, b: Scope) {
  a.returned ||= b.returned;
  a.exiting ||= b.exiting;
  a.loopExit = Math.max(a.loopExit ?? 0, b.loopExit ?? 0);
  if (a.cwd !== b.cwd) a.cwd = null;
  if (a.previous !== b.previous) a.previous = null;
  a.lastpipe ||= b.lastpipe;
  for (const key of keys) a.db.set(key, possible(setting(a, key), setting(b, key)));
  for (const name of new Set([...a.funcs.keys(), ...b.funcs.keys()]))
    a.funcs.set(name, new Set([...(a.funcs.get(name) ?? [null]), ...(b.funcs.get(name) ?? [null])]));
  if (a.local && b.local) for (const key of new Set([...a.local.keys(), ...b.local.keys()]))
    a.local.set(key, a.local.get(key) === true && b.local.get(key) === true);
}
function setDb(s: Scope, key: string, values: string[], widen = false) {
  s.db.set(key, widen || transferring(s) ? possible(setting(s, key), values) : values);
}

function subshell(node: BaseNode): boolean {
  if (node.type !== "CmdSubst") return ["Subshell", "ProcSubst", "CoprocClause"].includes(node.type);
  const sub = node as {tempFile?: boolean; replyVar?: boolean};
  return !sub.tempFile && !sub.replyVar;
}

function loopSetting(cmd: Command, file: ShellSource): [string, string[]] | undefined {
  if (cmd.type !== "ForClause" || cmd.loop?.type !== "WordIter" || !cmd.loop.name || !keys.includes(cmd.loop.name.value)) return;
  const items = cmd.loop.inPos.line && !cmd.select ? cmd.loop.items.map(item => shellWord(item, file)) : undefined;
  if (items?.length !== 0) return [cmd.loop.name.value,
    possible([], items?.map(word => word.hasExpansion ? unknown : word.value) ?? [unknown])];
}

function indirect(node: BaseNode, file: ShellSource, state: Scope) {
  if (node.type === "ParamExp") {
    const {param, exp} = node as ParamExp;
    if (param && keys.includes(param.value) && (exp?.op === Param.AssignUnset || exp?.op === Param.AssignUnsetOrNull))
      setDb(state, param.value, [unknown]);
  } else if (["ArithmExp", "ArithmCmd", "LetClause", "CStyleLoop"].includes(node.type))
    for (const key of keys) if (file.source(node).includes(key)) setDb(state, key, [unknown]);
}
const originals = new WeakMap<ShellInvocation, {node: Stmt; source: ShellSource}>();
export const originalShellCall = (call: ShellInvocation) => originals.get(call);

export function inspectShell(text: string, cwd: string): ShellInvocation[] {
  const commands: ShellInvocation[] = [];
  const scripts = new Map<string, ShellSource>();
  const functions = new Map<Stmt, {source: ShellSource; state: Scope; called?: boolean}>();
  const active = new Set<Stmt | ShellSource>();
  let steps = 0, bytes = 0, staticCheck = false;

  function run(node: Stmt | ShellSource, action: () => void) {
    if (staticCheck && active.has(node)) return;
    if (active.has(node) || active.size >= nestedShellLimit) throw Error("无法确定嵌套 shell 调用");
    active.add(node);
    try { action(); } finally { active.delete(node); }
  }

  function source(raw: string) {
    if (!scripts.has(raw)) {
      bytes += Buffer.byteLength(raw);
      if (bytes > 1_048_576) throw Error("shell 脚本超过安全检查上限");
      scripts.set(raw, shellSource(raw));
    }
    return scripts.get(raw)!;
  }

  function builtinEffects(state: Scope, bin: string | undefined, args: string[], dynamic: boolean, widen = false) {
    if (["pushd", "popd", "source", "."].includes(bin ?? "") || widen && bin === "cd")
      state.cwd = state.previous = null;
    if (bin === "shopt" && args.includes("lastpipe") && (args.includes("-s") || args.includes("-u")))
      state.lastpipe = args.includes("-s") || !!(widen || transferring(state)) && state.lastpipe;
    const sourced = bin === "source" || bin === ".";
    const unset = bin === "unset" && !args.includes("-f");
    const writes = ["read", "readarray", "mapfile", "getopts"].includes(bin ?? "") || bin === "printf" && args[0] === "-v";
    for (const key of keys) if (sourced || (unset || writes) && (dynamic || args.includes(key)))
      setDb(state, key, [unset && !dynamic ? "" : unknown], widen);
    if (bin === "unset" && !args.includes("-v")) {
      for (const [name, bodies] of state.funcs) if (dynamic || args.includes(name))
        state.funcs.set(name, new Set([...bodies, null]));
    }
  }

  function visit(value: unknown, file: ShellSource, state: Scope, inherited: Input, successful = false): boolean | void {
    if (!value || typeof value !== "object") return;
    if (++steps > 65_536) throw Error("shell 命令超过安全检查上限");
    const node = value as BaseNode;
    if (node.type !== "Stmt") {
      if (node.type === "IfClause") {
        const {cond, then, else: alternate} = node as Extract<Command, {type: "IfClause"}>;
        const branch = copy(state);
        visit(cond, file, branch, inherited);
        merge(state, branch);
        visit(then, file, branch, inherited);
        visit(alternate, file, state, inherited);
        merge(state, branch);
        return;
      }
      if (subshell(node)) {
        state = isolate(state);
        if (node.type === "CoprocClause" || (node as {op?: number}).op === Proc.CmdOut) inherited = {unknown: true};
      }
      indirect(node, file, state);
      for (const child of Object.values(node)) visit(child, file, state, inherited);
      return;
    }
    const stmt = node as Stmt;
    const {cmd, background, coprocess} = stmt;
    if (background || coprocess) state = isolate(state);
    visit(stmt.redirs, file, state, inherited);
    const redirs = stmt.redirs.map(redir => projectRedirection(redir, file));
    const redirect = redirs.findLast(redir => redir.fd === "0" && stdinOps.has(redir.op));
    const stdin: Input = redirect ? {redirect} : background || coprocess ? {unknown: true} : inherited;
    if (redirs.length && cmd?.type !== "CallExpr") {
      commands.push({raw: statementSource(stmt, file), words: [], prefix: unwrapShellPrefix([]),
        cwds: [state.cwd], redirs, stdin, inheritedDbSettings: []});
    }
    if (cmd?.type === "BinaryCmd") {
      if (!cmd.x || !cmd.y) throw Error("shell 二元表达式缺少操作数");
      const before = copy(state), count = commands.length;
      const pipe = cmd.op === Bin.Pipe || cmd.op === Bin.PipeAll, and = cmd.op === Bin.AndStmt;
      const knownCd = visit(cmd.x, file, pipe ? isolate(state) : state, stdin, and);
      const right = and ? state : pipe && !state.lastpipe ? isolate(before) : copy(before);
      const directCd = !cmd.x.negated && commands.length === count + 1 && commands[count].prefix.bin === "cd" &&
        !commands[count].functionInvocation;
      if (!and && !pipe && !directCd) merge(right, state);
      if (and && cmd.x.negated) merge(state, before);
      visit(cmd.y, file, right, pipe ? {pipeline: true, producer: cmd.x.cmd?.type === "CallExpr" &&
        commands.length === count + 1 ? commands[count] : undefined} : stdin, successful && and);
      if (pipe ? state.lastpipe : !knownCd && (!and || !successful)) merge(state, and ? before : right);
      return;
    }
    if (cmd?.type === "CallExpr") {
      const simple = cmd;
      const initial = callWords(simple, file);
      visit(simple, file, state, inherited);
      const call = invocationWords(initial);
      const {bin, args, dirs, environmentOverride} = call.prefix;
      const db = new Map(state.db), overrides = keys.filter(key => environmentOverride(key) !== undefined);
      for (const key of overrides) {
        const isolate = (s: Scope): Scope => ({...copy(s), returned: false, exiting: false, loopExit: 0});
const transferring = (s: Scope) => s.returned || s.exiting || s.loopExit;
const setting = environmentOverride(key)!;
        db.set(key, [call.words.some(word => word.hasExpansion && word.value === key + "=" + setting) ? unknown : setting]);
      }
      const invocation: ShellInvocation = {
        ...call, raw: statementSource(stmt, file), cwds: [state.cwd], redirs, stdin,
        inheritedDbSettings: [...db].flatMap(([key, values]) => values.length === 1 && !values[0] ? [] :
          values.map(value => key + "=" + value)),
      };
      commands.push(invocation);
      originals.set(invocation, {node: stmt, source: file});
      if (bin && call.words.at(-args.length - 1)?.hasExpansion) throw Error("无法确定 shell 命令名");
      const name = initial[simple.assigns.length]?.value;
      const candidates = name ? state.funcs.get(name) : undefined;
      const input = stdin.redirect ? {...stdin, indirect: true} as const : stdin;
      if (candidates) {
        invocation.functionInvocation = [...candidates].some(Boolean);
        let result: Scope | undefined;
        for (const fn of candidates) if (fn) {
          const definition = functions.get(fn)!;
          definition.called = true;
          const frame = {...isolate(state), db: new Map(db), local: new Map<string, boolean>()};
          run(fn, () => visit(fn, definition.source, frame, input));
          for (const [key, definite] of frame.local)
            frame.db.set(key, definite ? setting(state, key) : possible(setting(state, key), setting(frame, key)));
          for (const key of overrides) frame.db.set(key, setting(state, key));
          const restored = {...frame, local: state.local, returned: state.returned,
            exiting: state.exiting || frame.exiting, loopExit: Math.max(state.loopExit ?? 0, frame.loopExit ?? 0)};
          if (result) merge(result, restored);
          else result = restored;
        }
        if (result && !candidates.has(null)) {
          if (transferring(state)) merge(state, result);
          else Object.assign(state, result);
          return;
        }
        if (result) {
          if (["cd", "eval", "sh", "bash", "dash", "zsh", "ksh"].includes(name ?? ""))
            throw Error("无法确定条件 shell 函数绑定");
          merge(state, result);
        }
      }
      const scriptText = nestedText(invocation);
      if (scriptText !== undefined) {
        const inline = bin === "eval" && ["eval", "builtin", "command"].includes(name ?? "");
        const frame = inline ? {...state, db} : {...isolate(state), db, previous: null, funcs: new Map(), local: undefined, lastpipe: false};
        if (!inline) for (const dir of dirs)
          frame.cwd = call.words.some(word => word.hasExpansion && word.value.endsWith(dir)) ||
            !frame.cwd && !isAbsolute(dir) ? null :
            canonicalizeOsPath(frame.cwd ?? "/", dir) ?? resolve(frame.cwd ?? "/", dir);
        const nested = source(scriptText);
        run(nested, () => visit(nested.ast.stmts, nested, frame, input));
        if (inline) {
          for (const key of overrides) frame.db.set(key, possible(setting(state, key), setting(frame, key)));
          Object.assign(state, frame);
        }
      }
      if (!name) assignments(simple.assigns, file, state);
      const builtin = name === "command" || name === "builtin" ? bin : name;
      if (builtin === "cd") {
        const words = [...initial.filter(word => word.isEnvAssign),
          ...["cd", ...args].map(value => ({value, isEnvAssign: false}))];
        const dynamic = call.words.some(word => word.hasExpansion);
        const cwd = dynamic ? null : resolveCdTarget(state.cwd, state.previous, words);
        const literal = successful && !stmt.negated && !dynamic && args.length === 1 && !args[0].startsWith("-") &&
          !call.prefix.effective("CDPATH") && (state.cwd || isAbsolute(args[0]));
        const next = cwd ?? (literal ? resolve(state.cwd ?? "/", args[0]) : null);
        const leaving = transferring(state);
        state.previous = leaving && state.previous !== state.cwd ? null : state.cwd;
        state.cwd = leaving && state.cwd !== next ? null : next;
        return !!cwd && !leaving && !redirs.length && !stmt.negated;
      }
      if (builtin === "return" && state.local) state.returned = true;
      if (builtin === "exit") state.exiting = true;
      if (builtin === "break" || builtin === "continue") {
        const levels = Number(args[0] ?? "1");
        state.loopExit = Math.max(state.loopExit ?? 0,
          Number.isSafeInteger(levels) && levels > 0 ? levels : Infinity);
      }
      builtinEffects(state, builtin, args, call.words.some(word => word.hasExpansion));
      return;
    }
    if (cmd?.type === "FuncDecl" && cmd.name && cmd.body) {
      const earlier = transferring(state) ? state.funcs.get(cmd.name.value) ?? [null] : [];
      state.funcs.set(cmd.name.value, new Set([...earlier, cmd.body]));
      functions.set(cmd.body, {source: file, state: copy(state), called: functions.get(cmd.body)?.called});
    } else if (cmd?.type === "DeclClause") {
      visit(cmd.args, file, state, stdin);
      declarations(cmd, file, state);
    } else if (cmd?.type === "CaseClause") {
      visit(cmd.word, file, state, stdin);
      const entry = copy(state);
      let carry: Scope | undefined;
      for (const item of cmd.items) {
        const branch = copy(entry);
        if (carry) merge(branch, carry);
        visit([item.patterns, item.stmts], file, branch, stdin);
        merge(state, branch);
        carry = item.op === Case.Break ? undefined : branch;
      }
    } else if (cmd?.type === "ForClause" || cmd?.type === "WhileClause") {
      const frame = copy(state);
      scanLoop(cmd, file, frame);
      visit(cmd.type === "ForClause" ? cmd.loop : cmd.cond, file, frame, stdin);
      const binding = loopSetting(cmd, file);
      if (binding) setDb(frame, ...binding);
      visit(cmd.do, file, frame, stdin);
      frame.loopExit = Math.max(0, (frame.loopExit ?? 0) - 1);
      merge(state, frame);
    } else visit(cmd, file, state, stdin);
  }

  function scanLoop(root: Command, file: ShellSource, state: Scope) {
    const seen = new Set<object>(), pipes: (() => void)[] = [], called = new Set<string>();
    function scan(value: unknown, file: ShellSource) {
      if (!value || typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      if (++steps > 65_536) throw Error("shell 循环超过安全检查上限");
      const node = value as BaseNode;
      if (subshell(node)) return;
      if (node.type === "Stmt" && ((value as Stmt).background || (value as Stmt).coprocess)) return;
      const cmd = node as Command;
      if (cmd.type === "BinaryCmd" && (cmd.op === Bin.Pipe || cmd.op === Bin.PipeAll)) {
        pipes.push(() => scan(cmd.y, file));
        return;
      }
      if (cmd.type === "FuncDecl" && cmd.name && cmd.body) {
        if (!functions.has(cmd.body)) functions.set(cmd.body, {source: file, state: copy(state)});
        state.funcs.set(cmd.name.value, new Set([...(state.funcs.get(cmd.name.value) ?? [null]), cmd.body]));
        if (called.has(cmd.name.value)) scan(cmd.body, file);
        return;
      }
      if (cmd.type === "CallExpr" && cmd.args.length) {
        const call = invocationWords(callWords(cmd, file));
        const {bin, args} = call.prefix;
        const dynamic = call.words.some(word => word.hasExpansion);
        builtinEffects(state, bin, args, dynamic, true);
        if (bin) {
          called.add(bin);
          for (const body of state.funcs.get(bin) ?? []) if (body) scan(body, functions.get(body)!.source);
        }
        if (bin === "eval" && !dynamic) {
          const nested = source(args.join(" "));
          scan(nested.ast.stmts, nested);
        }
      }
      if (cmd.type === "CallExpr" && !cmd.args.length) assignments(cmd.assigns, file, state, false, true);
      if (cmd.type === "DeclClause") declarations(cmd, file, state, true);
      const binding = loopSetting(cmd, file);
      if (binding) setDb(state, ...binding, true);
      indirect(node, file, state);
      for (const child of Object.values(value)) scan(child, file);
    }
    scan(root, file);
    if (state.lastpipe) for (const pipe of pipes) pipe();
  }

  function declarations(cmd: Extract<Command, {type: "DeclClause"}>, file: ShellSource, state: Scope, widen = false) {
    const words = [...cmd.args, ...cmd.assigns];
    const flags = words.filter(word => !word.name).map(word => shellAssignment(word, file).value);
    if (flags.some(flag => /^-[A-Za-z]*n/.test(flag))) {
      for (const key of keys) setDb(state, key, [unknown], widen);
      return;
    }
    const typed = ["declare", "typeset"].includes(cmd.variant?.value ?? "");
    const global = typed && flags.some(flag => /^-[A-Za-z]*g/.test(flag));
    assignments(words, file, state, cmd.variant?.value === "local" || typed && !global, widen, global);
  }

  function assignments(items: Assign[], file: ShellSource, state: Scope, local = false, widen = false, global = false) {
    for (const node of items) {
      const key = node.name?.value;
      if (!key || !keys.includes(key) || node.naked && !local) continue;
      const word = shellAssignment(node, file);
      const values = [word.hasExpansion ? unknown : word.value.slice(key.length + 1)];
      const shadowed = global && state.local?.has(key);
      setDb(state, key, values, widen || shadowed);
      if (local) state.local?.set(key, !transferring(state) || state.local.get(key) === true);
      if (shadowed) state.local?.set(key, false);
    }
  }

  const file = source(text);
  const state: Scope = {cwd, previous: null, funcs: new Map(), db: new Map(keys.map(key => [key, [process.env[key] ?? ""]]))};
  run(file, () => visit(file.ast.stmts, file, state, {}));
  staticCheck = true;
  for (const [body, {source, state, called}] of functions)
    if (!called) run(body, () => visit(body, source, state, {}));
  return commands;
}

function nestedText(call: ShellInvocation): string | undefined {
  const {bin, args} = call.prefix;
  if (bin === "eval") {
    if (call.words.some(word => word.hasExpansion)) throw Error("无法确定 eval 脚本");
    return args.join(" ");
  }
  if (!["sh", "bash", "dash", "zsh", "ksh"].includes(bin ?? "")) return;
  let i = 0, readStdin = false;
  for (; i < args.length && args[i] !== "--" && args[i].startsWith("-"); i++) {
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(args[i])) {
      const word = call.words[call.words.length - args.length + i + 1];
      if (!word || word.hasExpansion) throw Error("无法确定 shell 的 -c 脚本");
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
