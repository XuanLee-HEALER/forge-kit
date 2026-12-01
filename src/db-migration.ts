import { normalizeDbHosts } from "./config";
import { canonicalizeOsPath, sha256File } from "./shared/path";

export const psqlOption = (arg: string) => arg.replace(/^-(?!-)[01aAbeEHnqstwWxXz]+/, "-");

function isAllowedDbcredSubstitution(
  inner: string,
  workbenchRoot: string,
  workdir: string,
): boolean {
  const trimmed = inner.trim();
  if (!trimmed || /[;|&`<>()\n\r\0'"]/.test(trimmed)) return false;
  const parts = trimmed.split(/[ \t]+/).filter(Boolean);
  const [bin, subcommand, envArg, ...flags] = parts;
  if (subcommand !== "dbcred") return false;
  if (!envArg || !/^[A-Za-z0-9._/-]+$/.test(bin)) return false;
  if (flags.length && !(flags.length === 1 && flags[0] === "--ro")) {
    return false;
  }
  if (!/^[A-Za-z0-9._-]+$/.test(envArg)) return false;
  // Never permit bare `dbcred` resolved via PATH; must be an explicit relative/absolute path
  if (!bin.includes("/")) return false;
  const expectedReal = canonicalizeOsPath(workbenchRoot, ".workbench/bin/forge");
  const candidateReal = canonicalizeOsPath(workdir, bin);
  if (!expectedReal || !candidateReal) return false;
  return candidateReal === expectedReal;
}

// The approval grammar accepts literal argv, one file input, and an optional
// credential substitution in a quoted URI. Anything outside it needs another command.
export function migrationMatches(cmd: string, root: string, cwd: string, runbook: {actions: {sql_files: {path: string; host: string; sha256: string}[]}}, prodHosts: string[]) {
  const credentials: string[] = [];
  const words: string[] = [];
  const files: string[] = [];
  let stdin = false;
  const lexer = /\s+|(?:2>&1|1>&2)(?=\s|$)|(?:0?<)|(?:[A-Za-z_]\w*=)?'(?:[^']*)'|(?:[A-Za-z_]\w*=)?"(?:[^"\\]*)"|[^\s'"\\;&|<>$()#~*?\x60]+/gy;
  if (/[\r\n\0]/.test(cmd)) return false;
  for (let pos = 0; pos < cmd.length;) {
    lexer.lastIndex = pos;
    const token = lexer.exec(cmd)?.[0];
    if (!token) return false;
    pos = lexer.lastIndex;
    if (!token.trim()) continue;
    if (/^\d+$/.test(token) && cmd[pos] === "<") return false;
    if (token === "<" || token === "0<") {
      if (stdin) return false;
      stdin = true;
      continue;
    }
    if (pos < cmd.length && !/[\s<]/.test(cmd[pos])) return false;
    if (token === "2>&1" || token === "1>&2") continue;
    let value = token;
    if (token.startsWith('"')) {
      value = token.replace(/^("(?:postgres(?:ql)?|mysql):\/\/)\$\(([^()]*)\)(?=@)/i, (_, scheme, inner) => {
        credentials.push(inner);
        return scheme + "credential";
      });
    }
    if (/[$\x60]/.test(value)) return false;
    value = value.replace(/^(.*?)['"](.*)['"]$/, "$1$2");
    (stdin ? files : words).push(value);
    stdin = false;
  }
  const env = new Map<string, string>();
  while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) {
    const [key, ...parts] = words.shift()!.split("=");
    env.set(key, parts.join("="));
  }
  const bin = words.shift()?.split("/").pop();
  if (stdin || !bin || !["mysql", "psql", "usql"].includes(bin)) return false;
  const setting = (key: string) => env.get(key) ?? process.env[key] ?? "";
  if (["PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PSQLRC", "USQLRC", "MYSQL_HOME",
       "MYSQL_GROUP_SUFFIX", "MYSQL_TEST_LOGIN_FILE"].some(key => setting(key))) return false;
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
    const connectionFlag = bin === "mysql" ? /^(?:-([uP])(.*)|--(port|user)(?:=(.*))?)$/ :
      /^(?:-([Up])(.*)|--(port|username)(?:=(.*))?)$/;
    const connection = bin !== "usql" && connectionFlag.exec(arg);
    if (connection) {
      const value = connection[2] || connection[4] || words[++i];
      if (!value || !/^[\w.-]+$/.test(value)) return false;
      continue;
    }
    if (bin !== "mysql" && arg === "-v" && words[i + 1] === "ON_ERROR_STOP=1") { i++; continue; }
    const flag = /^(--file|--host|--dbname)(?:=(.*))?$/.exec(arg) ?? /^(-[fhd])(.*)$/.exec(arg);
    if (flag) {
      const value = flag[2] || words[++i];
      if (!value || value.startsWith("-")) return false;
      if (["-f", "--file"].includes(flag[1]) && bin !== "mysql") files.push(value);
      else if (["-h", "--host"].includes(flag[1]) && bin !== "usql") hosts.push(value);
      else if (["-d", "--dbname"].includes(flag[1]) && bin === "psql" && database === undefined) database = value;
      else return false;
    } else if (!arg.startsWith("-") && database === undefined) database = arg;
    else return false;
  }
  if (database && /^(postgres(?:ql)?|mysql):\/\//i.test(database) && bin !== "mysql") {
    try {
      const uri = new URL(database);
      if (!uri.hostname || [...uri.searchParams.keys()].some(k => !["sslmode", "application_name"].includes(k))) return false;
      hosts.push(decodeURIComponent(uri.hostname));
    } catch { return false; }
  } else if (bin === "usql" || database && !/^[\w.-]+$/.test(database)) return false;
  if (!hosts.length) hosts.push(setting(bin === "mysql" ? "MYSQL_HOST" : "PGHOST"));
  const destinations = new Set(hosts.flatMap(normalizeDbHosts));
  const [host] = destinations;
  if (!host || destinations.size !== 1 || !prodHosts.includes(host) || files.length !== 1) return false;
  if (!credentials.every(inner => isAllowedDbcredSubstitution(inner, root, cwd))) return false;
  const path = canonicalizeOsPath(cwd, files[0]);
  return !!path && runbook.actions.sql_files.some(f => f.path === path && normalizeDbHosts(f.host).includes(host) && f.sha256 === sha256File(path));
}
