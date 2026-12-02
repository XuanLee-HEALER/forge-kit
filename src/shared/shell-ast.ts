import { BinCmdOperator as Bin, CaseOperator as Case, ParExpOperator as Param, ProcOperator as Proc, RedirOperator as Redir,
  type Assign, type BaseNode, type CallExpr, type Command, type ParamExp, type Redirect, type Stmt } from "sh-syntax/sync";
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

function inputRedirection({op, fd}: ShellRedirection): boolean {
  return stdinOps.has(op) && fd === "0";
}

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
const unknown = "${?}";
const dbKeys = ["PGHOST", "PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "MYSQL_HOST", "CLICKHOUSE_HOST",
  "PSQLRC", "USQLRC", "MYSQL_HOME", "MYSQL_GROUP_SUFFIX", "MYSQL_TEST_LOGIN_FILE"];
type Binding = {body: Stmt; file: ShellSource};
type Scope = {
  cwd: Directory;
  previous: Directory;
  db: Record<string, string[]>;
  functions: Map<string, Set<Binding | null>>;
  local?: Set<string>;
  lastpipe?: boolean;
  transfer?: boolean;
};

const originals = new WeakMap<ShellInvocation, {node: Stmt; source: ShellSource}>();
export const originalShellCall = (call: ShellInvocation) => originals.get(call);
const values = (scope: Scope, key: string) => scope.db[key] ?? [""];
const combine = (a: string[], b: string[]) => {
  const all = [...new Set([...a, ...b])];
  return all.length > 64 ? [unknown] : all;
};

function fork(scope: Scope): Scope {
  return {...scope, db: {...scope.db}, functions: new Map(scope.functions), local: scope.local && new Set(scope.local)};
}

function join(scope: Scope, other: Scope) {
  if (scope.cwd !== other.cwd) scope.cwd = null;
  if (scope.previous !== other.previous) scope.previous = null;
  for (const key of dbKeys) scope.db[key] = combine(values(scope, key), values(other, key));
  for (const name of new Set([...scope.functions.keys(), ...other.functions.keys()])) {
    const left = scope.functions.get(name) ?? [null], right = other.functions.get(name) ?? [null];
    scope.functions.set(name, new Set([...left, ...right]));
  }
  scope.lastpipe ||= other.lastpipe;
  scope.transfer ||= other.transfer;
  if (scope.local && other.local) {
    for (const key of new Set([...scope.local, ...other.local])) {
      if (scope.local.has(key) !== other.local.has(key)) {
        scope.local.delete(key);
        scope.db[key] = combine(scope.db[key], [unknown]);
      }
    }
  }
}

function assign(scope: Scope, key: string, setting: string[]) {
  scope.db[key] = scope.transfer ? combine(values(scope, key), setting) : setting;
}

function assignment(node: Assign, file: ShellSource) {
  const key = node.name?.value;
  const word = shellAssignment(node, file);
  return {key, value: word.hasExpansion ? unknown : key && word.value.slice(key.length + 1) || ""};
}

export function inspectShell(text: string, cwd: string): ShellInvocation[] {
  const emitted: ShellInvocation[] = [];
  const parsed = new Map<string, ShellSource>(), active = new Set<object>();
  const bindings = new Map<Stmt, {binding: Binding; scope: Scope; called?: boolean}>();
  let steps = 0, bytes = 0, staticDefinitions = false;

  function script(input: string) {
    if (!parsed.has(input)) {
      bytes += Buffer.byteLength(input);
      if (bytes > maxScriptBytes) throw Error("shell 脚本超过安全检查上限");
      parsed.set(input, shellSource(input));
    }
    return parsed.get(input)!;
  }

  function visitScope(node: object, visit: () => void) {
    if (active.has(node)) {
      if (staticDefinitions) return;
      throw Error("无法确定递归 shell 调用上下文");
    }
    if (active.size >= nestedShellLimit) throw Error("shell 脚本嵌套超过安全检查上限");
    active.add(node);
    try { visit(); } finally { active.delete(node); }
  }

  function walk(list: Stmt[], file: ShellSource, scope: Scope, input: Input) {
    for (const stmt of list) statement(stmt, file, scope, input);
  }

  function expand(node: unknown, file: ShellSource, scope: Scope, input: Input) {
    if (!node || typeof node !== "object") return;
    const expr = node as BaseNode;
    if (expr.type === "CmdSubst" || expr.type === "ProcSubst") {
      const sub = expr as BaseNode & {stmts: Stmt[]; tempFile?: boolean; replyVar?: boolean; op?: number};
      visitScope(sub, () => walk(sub.stmts, file, sub.tempFile || sub.replyVar ? scope : fork(scope),
        sub.op === Proc.CmdOut ? {unknown: true} : input));
      return;
    }
    for (const child of Object.values(node)) expand(child, file, scope, input);
    const param = expr as ParamExp;
    if (expr.type === "ParamExp" && param.param && dbKeys.includes(param.param.value) &&
        (param.exp?.op === Param.AssignUnset || param.exp?.op === Param.AssignUnsetOrNull))
      assign(scope, param.param.value, combine(values(scope, param.param.value), [unknown]));
    if (["ArithmExp", "ArithmCmd", "LetClause", "CStyleLoop"].includes(expr.type))
      for (const key of dbKeys) if (file.source(expr).includes(key)) assign(scope, key, [unknown]);
  }

  // Returns true only when a literal builtin cd establishes the successful directory.
  function statement(stmt: Stmt, file: ShellSource, state: Scope, input: Input, successful = false): boolean {
    if (++steps > maxSteps) throw Error("shell 命令超过安全检查上限");
    const {cmd, background, coprocess, negated} = stmt;
    const scope = background || coprocess ? fork(state) : state;
    const redirs = stmt.redirs.map(node => projectRedirection(node, file));
    expand(stmt.redirs, file, scope, input);
    const redirect = redirs.findLast(inputRedirection);
    const stdin: Input = redirect ? {redirect} : background || coprocess ? {unknown: true} : input;
    if (redirs.length || !cmd || cmd.type === "CallExpr") {
      const callExpr = cmd?.type === "CallExpr" ? cmd : null;
      const words = callExpr ? callWords(callExpr, file) : [];
      if (callExpr) expand(callExpr, file, scope, input);
      const call = invocationWords(words);
      const {bin, args, dirs, environmentOverride} = call.prefix;
      const executable = call.words.length - args.length - 1;
      if (bin && call.words[executable]?.hasExpansion) throw Error("无法确定 shell 命令名");
      const newDb = fork(scope);
      const overrides = dbKeys.filter(key => environmentOverride(key) !== undefined);
      for (const key of overrides) {
        const setting = environmentOverride(key)!;
        const binding = call.words.slice(0, Math.max(0, executable)).findLast(word => word.value.startsWith(key + "="));
        newDb.db[key] = [binding?.hasExpansion && binding.value === key + "=" + setting ? unknown : setting];
      }
      const invocation: ShellInvocation = {
        ...call, cwds: [scope.cwd], redirs, stdin,
        raw: callExpr || !cmd ? statementSource(stmt, file) :
          file.text.slice(file.offset(stmt.redirs[0].start), file.offset(redirectEnd(stmt.redirs.at(-1)!))),
        inheritedDbSettings: Object.entries(newDb.db).flatMap(([key, items]) =>
          items.length === 1 && !items[0] ? [] : items.map(value => key + "=" + value)),
      };
      emitted.push(invocation);
      if (!cmd) return false;
      if (callExpr) {
        originals.set(invocation, {node: stmt, source: file});
        const actual = words[callExpr.assigns.length]?.value;
        if (!actual) applyAssignments(callExpr.assigns, file, scope);
        const functions = actual && actual === bin ? scope.functions.get(actual) : undefined;
        const inherited = stdin.redirect ? {...stdin, indirect: true} as const : stdin;
        if (functions?.size) {
          invocation.functionInvocation = !functions.has(null);
          let result: Scope | undefined;
          for (const binding of functions) {
            if (!binding) continue;
            const frame: Scope = {...fork(newDb), local: new Set<string>(), transfer: false};
            bindings.get(binding.body)!.called = true;
            visitScope(binding.body, () => statement(binding.body, binding.file, frame, inherited));
            for (const key of [...overrides, ...(frame.local ?? [])]) frame.db[key] = values(scope, key);
            frame.local = scope.local && new Set(scope.local);
            frame.transfer = scope.transfer;
            if (result) join(result, frame);
            else result = frame;
          }
          if (result) {
            result.local = scope.local;
            if (functions.has(null)) join(scope, result);
            else { Object.assign(scope, result); return false; }
          }
        }
        const nested = shellScript(invocation);
        if (nested) {
          const inline = nested.inline && (actual === bin || actual === "command" || actual === "builtin");
          const frame = inline ? newDb : {...newDb, previous: null, functions: new Map(), lastpipe: false};
          if (!inline) for (const dir of dirs)
            frame.cwd = /[$`]/.test(dir) || !frame.cwd && !isAbsolute(dir) ? null :
              canonicalizeOsPath(frame.cwd ?? "/", dir) ?? resolve(frame.cwd ?? "/", dir);
          const source = script(nested.text);
          visitScope(source, () => walk(source.ast.stmts, source, frame, inherited));
          if (inline) {
            for (const key of overrides) frame.db[key] = combine(values(scope, key), values(frame, key));
            Object.assign(scope, frame);
          }
        }
        if (actual !== bin && actual !== "command" && actual !== "builtin") return false;
        if (bin === "cd") {
          const target = resolveCdTarget(scope.cwd, scope.previous, [
            ...words.filter(word => word.isEnvAssign), ...["cd", ...args].map(value => ({value, isEnvAssign: false})),
          ]);
          const staticPath = !words.some(word => word.hasExpansion) && !scope.transfer;
          const known = !!target && staticPath;
          const literal = successful && !negated && staticPath && args.length === 1 &&
            !args[0].startsWith("-") && !process.env.CDPATH && (scope.cwd || isAbsolute(args[0]));
          const previous = scope.cwd;
          scope.cwd = known ? target : literal ? resolve(previous ?? "/", args[0]) : null;
          if (!scope.transfer) scope.previous = previous;
          return known && !redirs.length && !negated;
        }
        if (["pushd", "popd", "source", "."].includes(bin ?? "")) scope.previous = scope.cwd = null;
        if (["return", "exit", "break", "continue"].includes(bin ?? "")) scope.transfer = true;
        applyBuiltins(scope, bin, args, call.words.some(word => word.hasExpansion));
        return false;
      }
    }
    compound(cmd, file, scope, stdin, successful && !negated);
    return false;
  }

  function applyBuiltins(scope: Scope, bin: string | undefined, args: string[], dynamic: boolean) {
    if (bin === "shopt" && args.includes("lastpipe"))
      scope.lastpipe = args.includes("-s") || !args.includes("-u") && scope.lastpipe;
    if (bin === "unset" && !args.includes("-v"))
      for (const name of args) if (scope.functions.has(name)) scope.functions.set(name, new Set([...scope.functions.get(name)!, null]));
    const unset = bin === "unset" && !args.includes("-f");
    const changes = unset || ["read", "readarray", "mapfile", "getopts"].includes(bin ?? "") || bin === "printf" && args[0] === "-v";
    for (const key of dbKeys) {
      if (bin === "." || bin === "source" || changes && (dynamic || args.includes(key)))
        assign(scope, key, [unset && !dynamic ? "" : unknown]);
    }
  }

  function applyAssignments(nodes: Assign[], file: ShellSource, scope: Scope, local = false) {
    for (const node of nodes) {
      const {key, value} = assignment(node, file);
      if (!key || !dbKeys.includes(key) || node.naked && !local) continue;
      if (local) scope.local?.add(key);
      assign(scope, key, [value]);
    }
  }

  function compound(cmd: Command, file: ShellSource, scope: Scope, input: Input, successful = false) {
    switch (cmd.type) {
      case "BinaryCmd": {
        if (!cmd.x || !cmd.y) throw Error("shell 二元表达式缺少操作数");
        const before = fork(scope);
        if (cmd.op === Bin.Pipe || cmd.op === Bin.PipeAll) {
          const index = emitted.length;
          statement(cmd.x, file, before, input);
          const producer = cmd.x.cmd?.type === "CallExpr" && emitted.length === index + 1 ? emitted[index] : undefined;
          const right = fork(scope);
          statement(cmd.y, file, right, {pipeline: true, producer});
          if (scope.lastpipe) join(scope, right);
        } else {
          const count = emitted.length;
          const and = cmd.op === Bin.AndStmt;
          const knownCd = statement(cmd.x, file, scope, input, and);
          const directCd = !cmd.x.negated && cmd.x.cmd?.type === "CallExpr" &&
            emitted.length === count + 1 && emitted.at(-1)?.prefix.bin === "cd" && !emitted.at(-1)?.functionInvocation;
          const bypass = fork(scope);
          if (!knownCd && (directCd || !scope.transfer)) join(bypass, before);
          if (and) {
            statement(cmd.y, file, scope, input, successful);
            if (!knownCd && !successful) join(scope, bypass);
          } else {
            // A failed direct cd retains its incoming directory.
            const right = directCd ? before : bypass;
            statement(cmd.y, file, right, input);
            if (!knownCd) join(scope, right);
          }
        }
        break;
      }
      case "Block": walk(cmd.stmts, file, scope, input); break;
      case "Subshell": walk(cmd.stmts, file, fork(scope), input); break;
      case "IfClause": {
        const tested = fork(scope);
        const knownCd = cmd.cond.length === 1 && statement(cmd.cond[0], file, scope, input);
        if (cmd.cond.length > 1) walk(cmd.cond, file, scope, input);
        const other = fork(knownCd ? tested : scope);
        if (!knownCd) join(other, tested);
        walk(cmd.then, file, scope, input);
        if (cmd.else) compound(cmd.else, file, other, input);
        if (!knownCd) join(scope, other);
        break;
      }
      case "CaseClause": {
        expand(cmd.word, file, scope, input);
        const start = fork(scope);
        let carry: Scope | undefined;
        for (const item of cmd.items) {
          const branch = fork(start);
          if (carry) join(branch, carry);
          expand(item.patterns, file, branch, input);
          walk(item.stmts, file, branch, input);
          join(scope, branch);
          carry = item.op === Case.Break ? undefined : branch;
        }
        break;
      }
      case "ForClause":
      case "WhileClause": {
        const frame = fork(scope);
        const condition = cmd.type === "WhileClause" ? cmd.cond : [];
        summarizeLoop([condition, cmd.do], file, frame);
        if (cmd.type === "ForClause") {
          expand(cmd.loop, file, frame, input);
          if (cmd.loop?.type === "WordIter" && cmd.loop.name && dbKeys.includes(cmd.loop.name.value)) {
            const items = cmd.loop.inPos.line && !cmd.select ? cmd.loop.items.map(item => shellWord(item, file)) : null;
            const possible = items?.map(item => item.hasExpansion ? unknown : item.value) ?? [unknown];
            if (possible.length) frame.db[cmd.loop.name.value] = combine([], possible);
          }
        }
        walk(condition, file, frame, input);
        walk(cmd.do, file, frame, input);
        join(scope, frame);
        break;
      }
      case "FuncDecl": {
        if (!cmd.name || !cmd.body) break;
        const binding = register(cmd.body, file, scope);
        scope.functions.set(cmd.name.value, new Set([binding]));
        bindings.get(cmd.body)!.scope = fork(scope);
        break;
      }
      case "DeclClause": {
        const args = [...cmd.args, ...cmd.assigns];
        expand(args, file, scope, input);
        const flags = args.filter(arg => !arg.name).map(arg => shellAssignment(arg, file).value);
        const local = cmd.variant?.value === "local" || ["declare", "typeset"].includes(cmd.variant?.value ?? "") &&
          !flags.some(flag => /^-[a-zA-Z]*g/.test(flag));
        if (flags.some(flag => /^-[a-zA-Z]*n/.test(flag))) {
          for (const key of dbKeys) assign(scope, key, [unknown]);
        } else applyAssignments(args, file, scope, local);
        break;
      }
      case "TimeClause":
        if (cmd.stmt) statement(cmd.stmt, file, scope, input);
        break;
      case "CoprocClause":
        expand(cmd.name, file, scope, input);
        if (cmd.stmt) statement(cmd.stmt, file, fork(scope), {unknown: true});
        break;
      default: expand(cmd, file, scope, input);
    }
  }

  function register(body: Stmt, file: ShellSource, scope: Scope) {
    const known = bindings.get(body);
    if (known) return known.binding;
    const binding = {body, file};
    bindings.set(body, {binding, scope: fork(scope)});
    return binding;
  }

  function summarizeLoop(nodes: unknown, file: ShellSource, scope: Scope) {
    const seen = new Set<object>(), deferred: (() => void)[] = [], called = new Set<string>();
    const scan = (node: unknown, source: ShellSource) => {
      if (!node || typeof node !== "object" || seen.has(node)) return;
      if (++steps > maxSteps) throw Error("shell 循环超过安全检查上限");
      seen.add(node);
      const expr = node as BaseNode;
      if (["Subshell", "CoprocClause", "ProcSubst"].includes(expr.type)) return;
      if (expr.type === "CmdSubst" && !(node as {tempFile?: boolean; replyVar?: boolean}).tempFile &&
          !(node as {replyVar?: boolean}).replyVar) return;
      if (expr.type === "Stmt" && ((node as Stmt).background || (node as Stmt).coprocess)) return;
      if (expr.type === "FuncDecl") {
        const {name, body} = node as Extract<Command, {type: "FuncDecl"}>;
        if (name && body) {
          const binding = register(body, source, scope);
          scope.functions.set(name.value, new Set([...(scope.functions.get(name.value) ?? [null]), binding]));
          if (called.has(name.value)) scan(body, source);
        }
        return;
      }
      if (expr.type === "BinaryCmd") {
        const bin = node as Extract<Command, {type: "BinaryCmd"}>;
        if (bin.op === Bin.Pipe || bin.op === Bin.PipeAll) {
          deferred.push(() => scan(bin.y, source));
          return;
        }
      }
      const call = expr.type === "CallExpr" ? expr as CallExpr : null;
      const decl = expr.type === "DeclClause" ? expr as Extract<Command, {type: "DeclClause"}> : null;
      const frame = {...scope, transfer: true};
      applyAssignments(decl ? [...decl.args, ...decl.assigns] : call && !call.args.length ? call.assigns : [], source, frame);
      if (call?.args.length) {
        const {words, prefix: {bin, args}} = invocationWords(callWords(call, source));
        const dynamic = words.some(word => word.hasExpansion);
        if (["cd", "pushd", "popd", "source", "."].includes(bin ?? "")) scope.cwd = scope.previous = null;
        applyBuiltins(frame, bin, args, dynamic);
        scope.lastpipe ||= frame.lastpipe;
        if (bin === "eval" && !dynamic) {
          const nested = script(args.join(" "));
          scan(nested.ast.stmts, nested);
        }
        if (bin) called.add(bin);
        for (const binding of scope.functions.get(bin ?? "") ?? []) if (binding) scan(binding.body, binding.file);
      }
      const param = expr as ParamExp;
      if (expr.type === "ParamExp" && param.param && dbKeys.includes(param.param.value) &&
          (param.exp?.op === Param.AssignUnset || param.exp?.op === Param.AssignUnsetOrNull))
        assign(frame, param.param.value, [unknown]);
      if (["ArithmExp", "ArithmCmd", "LetClause", "CStyleLoop"].includes(expr.type))
        for (const key of dbKeys) if (source.source(expr).includes(key)) assign(frame, key, [unknown]);
      for (const child of Object.values(node)) scan(child, source);
    };
    scan(nodes, file);
    if (scope.lastpipe) for (const tail of deferred) tail();
  }

  const scope: Scope = {
    cwd, previous: null, functions: new Map(),
    db: Object.fromEntries(dbKeys.filter(key => process.env[key]).map(key => [key, [process.env[key]!]])),
  };
  const file = script(text);
  visitScope(file, () => walk(file.ast.stmts, file, scope, {}));
  staticDefinitions = true;
  for (const {binding, scope, called} of bindings.values()) {
    if (!called) visitScope(binding.body, () => statement(binding.body, binding.file, scope, {}));
  }
  return emitted;
}
