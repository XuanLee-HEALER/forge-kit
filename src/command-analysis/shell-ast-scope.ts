import {
  ParExpOperator as Param,
  type BaseNode,
  type Command,
  type ParamExp,
  type Stmt,
} from "sh-syntax/sync";
import { shellWord, type ShellSource } from "./shell-words";

export type Directory = string | null;

export const nestedShellLimit = 24;
export const unknown = "${?}";
export const keys = [
  "PGHOST",
  "PGHOSTADDR",
  "PGSERVICE",
  "PGSERVICEFILE",
  "MYSQL_HOST",
  "CLICKHOUSE_HOST",
  "PSQLRC",
  "USQLRC",
  "MYSQL_HOME",
  "MYSQL_GROUP_SUFFIX",
  "MYSQL_TEST_LOGIN_FILE",
];
export type Scope = {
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
/** Copy mutable scope maps before exploring a separate control-flow path. */
export const copy = (s: Scope): Scope => ({
  ...s,
  db: new Map(s.db),
  funcs: new Map(s.funcs),
  local: s.local && new Map(s.local),
});
/** A nested scope inherits values but begins without pending control transfer. */
export const isolate = (s: Scope): Scope => ({ ...copy(s), returned: false, exiting: false, loopExit: 0 });
/** Return the pending control transfer, if any. */
export const transferring = (s: Scope) => s.returned || s.exiting || s.loopExit;
/** An absent setting has the same projection as an empty value. */
export const setting = (s: Scope, key: string) => s.db.get(key) ?? [""];
/** Widen the alternatives to unknown once the bounded set is exceeded. */
export function possible(a: string[], b: string[]) {
  const values = [...new Set([...a, ...b])];
  return values.length > 64 ? [unknown] : values;
}
/** Join possible execution paths into the destination scope. */
export function merge(a: Scope, b: Scope) {
  a.returned ||= b.returned;
  a.exiting ||= b.exiting;
  a.loopExit = Math.max(a.loopExit ?? 0, b.loopExit ?? 0);
  if (a.cwd !== b.cwd) a.cwd = null;
  if (a.previous !== b.previous) a.previous = null;
  a.lastpipe ||= b.lastpipe;
  for (const key of a.db.keys()) a.db.set(key, possible(setting(a, key), setting(b, key)));
  for (const name of new Set([...a.funcs.keys(), ...b.funcs.keys()]))
    a.funcs.set(name, new Set([...(a.funcs.get(name) ?? [null]), ...(b.funcs.get(name) ?? [null])]));
  if (a.local && b.local)
    for (const key of new Set([...a.local.keys(), ...b.local.keys()]))
      a.local.set(key, a.local.get(key) === true && b.local.get(key) === true);
}
/** Widen conditional assignments instead of discarding previously possible settings. */
export function setDb(s: Scope, key: string, values: string[], widen = false) {
  s.db.set(key, widen || transferring(s) ? possible(setting(s, key), values) : values);
}

/** Identify AST nodes that do not propagate their scope to the caller. */
export function subshell(node: BaseNode): boolean {
  if (node.type !== "CmdSubst") return ["Subshell", "ProcSubst", "CoprocClause"].includes(node.type);
  const sub = node as { tempFile?: boolean; replyVar?: boolean };
  return !sub.tempFile && !sub.replyVar;
}

/** Project possible values of a tracked loop variable when its iterable is statically bounded. */
export function loopSetting(cmd: Command, file: ShellSource, state: Scope): [string, string[]] | undefined {
  if (
    cmd.type !== "ForClause" ||
    cmd.loop?.type !== "WordIter" ||
    !cmd.loop.name ||
    !state.db.has(cmd.loop.name.value)
  )
    return;
  const items =
    cmd.loop.inPos.line && !cmd.select ? cmd.loop.items.map((item) => shellWord(item, file)) : undefined;
  if (items?.length !== 0)
    return [
      cmd.loop.name.value,
      possible([], items?.map((word) => (word.hasExpansion ? unknown : word.value)) ?? [unknown]),
    ];
}

/** Mark tracked settings unknown when an indirect expression can change them. */
export function indirect(node: BaseNode, file: ShellSource, state: Scope) {
  if (node.type === "ParamExp") {
    const { param, exp } = node as ParamExp;
    if (
      param &&
      state.db.has(param.value) &&
      (exp?.op === Param.AssignUnset || exp?.op === Param.AssignUnsetOrNull)
    )
      setDb(state, param.value, [unknown]);
  } else if (["ArithmExp", "ArithmCmd", "LetClause", "CStyleLoop"].includes(node.type))
    for (const key of state.db.keys()) if (file.source(node).includes(key)) setDb(state, key, [unknown]);
}
