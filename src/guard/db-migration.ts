import { RedirOperator as Redir, type CmdSubst, type Stmt, type Word } from "sh-syntax/sync";
import { originalShellCall, type ShellInvocation } from "../command-analysis/shell-ast";
import { shellWord, type ShellSource, type ShellWord } from "../command-analysis/shell-words";
import { normalizeDbHosts } from "../shared/db-host";
import { canonicalizeOsPath, sha256File } from "../shared/path";

export const psqlOption = (arg: string) => arg.replace(/^-(?!-)[01aAbeEHnqstwWxXz]+/, "-");

function isAllowedDbcredSubstitution(
  substitution: CmdSubst,
  source: ShellSource,
  workbenchRoot: string,
  workdir: string,
): boolean {
  const [stmt] = substitution.stmts;
  if (
    substitution.backquotes ||
    substitution.tempFile ||
    substitution.replyVar ||
    substitution.stmts.length !== 1 ||
    !plainCall(stmt) ||
    stmt.semicolon.line ||
    stmt.cmd.assigns.length
  )
    return false;
  const parts = stmt.cmd.args.map((word) => {
    const [part] = word.parts;
    return word.parts.length === 1 && part.type === "Lit" && source.source(part) === part.value
      ? part.value
      : "";
  });
  const [bin, subcommand, envArg, ...flags] = parts;
  if (
    !/^[A-Za-z0-9._/-]+$/.test(bin ?? "") ||
    !bin.includes("/") ||
    subcommand !== "dbcred" ||
    !/^[A-Za-z0-9._-]+$/.test(envArg ?? "") ||
    flags.length > 1 ||
    (flags.length === 1 && flags[0] !== "--ro")
  )
    return false;
  // Credentials may only come from the installed Forge executable.
  const expected = canonicalizeOsPath(workbenchRoot, ".workbench/bin/forge");
  return !!expected && canonicalizeOsPath(workdir, bin) === expected;
}

function plainCall(stmt: Stmt): stmt is Stmt & { cmd: NonNullable<Stmt["cmd"]> & { type: "CallExpr" } } {
  return (
    stmt.cmd?.type === "CallExpr" &&
    !stmt.negated &&
    !stmt.background &&
    !stmt.coprocess &&
    !stmt.redirs.length
  );
}

function migrationWord(node: Word, source: ShellSource, credentials?: CmdSubst[]): string | null {
  const [part] = node.parts;
  if (node.parts.length !== 1) return null;
  if (part.type === "Lit")
    return /[\s'"\\;&|<>$()#~*?\[\x60]/.test(part.value) || part.value !== source.source(part)
      ? null
      : part.value;
  if (part.type === "SglQuoted" && !part.dollar) return /[$\x60]/.test(part.value) ? null : part.value;
  if (part.type !== "DblQuoted" || part.dollar) return null;
  const [first, subst, last] = part.parts;
  if (part.parts.length === 0) return "";
  if (part.parts.length === 1 && first.type === "Lit" && !/[\\$\x60]/.test(first.value)) return first.value;
  if (
    credentials &&
    part.parts.length === 3 &&
    first.type === "Lit" &&
    subst.type === "CmdSubst" &&
    last.type === "Lit" &&
    /^(?:postgres(?:ql)?|mysql):\/\/$/i.test(first.value) &&
    /^@[^\\$\x60]+$/.test(last.value)
  ) {
    credentials.push(subst);
    return first.value + "credential" + last.value;
  }
  return null;
}

export function migrationCredentialUri(
  call: ShellInvocation,
  root: string,
  cwds: (string | null)[],
  database: string,
  word?: ShellWord,
) {
  const original = originalShellCall(call);
  if (original?.node.cmd?.type !== "CallExpr" || !cwds.length) return;
  const { source } = original;
  for (const arg of original.node.cmd.args) {
    if (word && (arg.start !== word.start || arg.end !== word.end)) continue;
    if (shellWord(arg, source).value !== database) continue;
    const credentials: CmdSubst[] = [];
    const uri = migrationWord(arg, source, credentials);
    if (
      uri &&
      credentials.length &&
      cwds.every(
        (cwd) =>
          cwd &&
          credentials.every((substitution) => isAllowedDbcredSubstitution(substitution, source, root, cwd)),
      )
    )
      return uri;
  }
}

export function migrationUriOptionsAreSafe(database: string, uri: URL): boolean {
  const validConnectTimeout = /^[1-9]\d{0,3}$/;
  if (uri.searchParams.has("connect_timeout")) {
    // URL removes tabs and trailing whitespace. Validate the original query too.
    const rawQuery = database.slice(database.indexOf("?")).split("#", 1)[0];
    const rawTimeouts = new URLSearchParams(rawQuery).getAll("connect_timeout");
    if (
      rawTimeouts.length !== uri.searchParams.getAll("connect_timeout").length ||
      rawTimeouts.some((value) => !validConnectTimeout.test(value))
    )
      return false;
  }
  for (const [key, value] of uri.searchParams) {
    if (key === "connect_timeout" && validConnectTimeout.test(value)) continue;
    if (key !== "sslmode" && key !== "application_name") return false;
  }
  return true;
}

// An approved migration binds one literal file and one destination to a pin.
export function migrationMatches(
  call: ShellInvocation,
  root: string,
  cwd: string,
  runbook: { actions: { sql_files: { path: string; host: string; sha256: string }[] } },
  prodHosts: string[],
) {
  const original = originalShellCall(call);
  if (!original || /[\r\n]/.test(call.raw)) return false;
  const { node, source } = original;
  if (node.cmd?.type !== "CallExpr" || node.negated || node.background || node.coprocess) return false;
  const credentials: CmdSubst[] = [];
  const words: string[] = [];
  const files: string[] = [];
  for (const assign of node.cmd.assigns) {
    if (
      !assign.name ||
      !/^[A-Za-z_]\w*$/.test(assign.name.value) ||
      assign.append ||
      assign.array ||
      assign.index ||
      (assign.value && migrationWord(assign.value, source) === null)
    )
      return false;
  }
  for (const arg of node.cmd.args) {
    const value = migrationWord(arg, source, credentials);
    if (value === null) return false;
    words.push(value);
  }
  for (const redir of node.redirs) {
    if (redir.op === Redir.DplOut && /^(?:2>&1|1>&2)$/.test(source.source(redir))) continue;
    if (redir.op !== Redir.RdrIn || (redir.n && redir.n.value !== "0") || !redir.word || files.length)
      return false;
    const value = migrationWord(redir.word, source);
    if (!value) return false;
    files.push(value);
  }
  const bin = words.shift()?.split("/").pop();
  if (!bin || !["mysql", "psql", "usql"].includes(bin)) return false;
  const settings = (key: string) =>
    call.inheritedDbSettings
      .filter((value) => value.startsWith(key + "="))
      .map((value) => value.slice(key.length + 1));
  if (
    [
      "PGHOSTADDR",
      "PGSERVICE",
      "PGSERVICEFILE",
      "PSQLRC",
      "USQLRC",
      "MYSQL_HOME",
      "MYSQL_GROUP_SUFFIX",
      "MYSQL_TEST_LOGIN_FILE",
    ].some((key) => settings(key).some(Boolean))
  )
    return false;
  const hosts: string[] = [];
  let database: string | undefined;
  for (let i = 0; i < words.length; i++) {
    // psql scans boolean shorthands until the first option consuming a value.
    const arg = bin === "psql" ? psqlOption(words[i]) : words[i];
    if (bin === "psql" && arg === "-" && words[i] !== "-") continue;
    if (bin === "mysql" && (arg === "--ssl-mode" || arg.startsWith("--ssl-mode="))) {
      const mode = arg === "--ssl-mode" ? words[++i] : arg.slice("--ssl-mode=".length);
      if (!/^(DISABLED|PREFERRED|REQUIRED|VERIFY_CA|VERIFY_IDENTITY)$/i.test(mode ?? "")) return false;
      continue;
    }
    if (bin !== "mysql" && /^(?:-X|-w|-q|--quiet|--single-transaction)$/.test(arg)) continue;
    if (bin === "psql" && ["--no-psqlrc", "--no-password"].includes(arg)) continue;
    const connectionFlag =
      bin === "mysql"
        ? /^(?:-([uP])(.*)|--(port|user)(?:=(.*))?)$/
        : /^(?:-([Up])(.*)|--(port|username)(?:=(.*))?)$/;
    const connection = bin !== "usql" && connectionFlag.exec(arg);
    if (connection) {
      const value = connection[2] || connection[4] || words[++i];
      if (!value || !/^[\w.-]+$/.test(value)) return false;
      continue;
    }
    if (bin !== "mysql" && arg === "-v" && words[i + 1] === "ON_ERROR_STOP=1") {
      i++;
      continue;
    }
    const flag = /^(--file|--host|--dbname)(?:=(.*))?$/.exec(arg) ?? /^(-[fhd])(.*)$/.exec(arg);
    if (flag) {
      const value = flag[2] || words[++i];
      if (!value || value.startsWith("-")) return false;
      if (["-f", "--file"].includes(flag[1]) && bin !== "mysql") files.push(value);
      else if (["-h", "--host"].includes(flag[1]) && bin !== "usql") hosts.push(value);
      else if (["-d", "--dbname"].includes(flag[1]) && bin === "psql" && database === undefined)
        database = value;
      else return false;
    } else if (!arg.startsWith("-") && database === undefined) database = arg;
    else return false;
  }
  if (database && /^(postgres(?:ql)?|mysql):\/\//i.test(database) && bin !== "mysql") {
    try {
      const uri = new URL(database);
      if (!uri.hostname || !migrationUriOptionsAreSafe(database, uri)) return false;
      hosts.push(decodeURIComponent(uri.hostname));
    } catch {
      return false;
    }
  } else if (bin === "usql" || (database && !/^[\w.-]+$/.test(database))) return false;
  if (!hosts.length) {
    const inherited = settings(bin === "mysql" ? "MYSQL_HOST" : "PGHOST");
    if (!inherited.length || inherited.some((host) => !host || /[$\x60]/.test(host))) return false;
    hosts.push(...inherited);
  }
  const destinations = new Set(hosts.flatMap(normalizeDbHosts));
  const [host] = destinations;
  if (!host || destinations.size !== 1 || !prodHosts.includes(host) || files.length !== 1) return false;
  if (!credentials.every((inner) => isAllowedDbcredSubstitution(inner, source, root, cwd))) return false;
  const path = canonicalizeOsPath(cwd, files[0]);
  return (
    !!path &&
    runbook.actions.sql_files.some(
      (f) => f.path === path && normalizeDbHosts(f.host).includes(host) && f.sha256 === sha256File(path),
    )
  );
}
