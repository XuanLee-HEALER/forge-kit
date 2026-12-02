import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { RedirOperator as Redir } from "sh-syntax/sync";
import { normalizeDbHosts } from "../config";
import { staticStdin, type ShellInvocation } from "./shell-ast";
import { classifySql, type SqlClassification, type SqlDialect } from "./sql";

function options(valued: string, flags: string, shortFlags = "") {
  const entries = (list: string, type: "string" | "boolean") => list.split(" ").filter(Boolean).map(entry => {
    const [name, short] = entry.split(":");
    return [name, short ? {type, short} : {type}] as const;
  });
  return Object.fromEntries<ParseArgsOptionsConfig[string]>([
    ...entries(valued, "string"), ...entries(flags + " " + [...shortFlags].map(s => s + ":" + s).join(" "), "boolean"),
  ]);
}

const table = "field-separator:F record-separator:R pset:P table-attr:T output:o";
const tableFlags = "csv no-align html quiet tuples-only expanded field-separator-zero record-separator-zero password no-password list";
const clients = {
  psql: options(table + " command:c dbname:d file:f host:h log-file:L port:p username:U set:v variable",
    tableFlags + " echo-all echo-errors echo-hidden echo-queries help no-psqlrc no-readline single-step single-line single-transaction version", "01aAbeEHlnqSstVwWxXz?"),
  usql: options(table + " command:c dbname:d file:f set:v variable",
    tableFlags + " echo-hidden help json markdown no-init no-rc no-usqlrc no-readline single-transaction version vertical", "01aAbCeEGHJlMqtVwWxXz?"),
  mysql: options("character-sets-dir connect-timeout database:D default-auth default-character-set defaults-extra-file defaults-file defaults-group-suffix dns-srv-name execute:e host:h init-command init-command-add load-data-local-dir login-path max-allowed-packet net-buffer-length password:p password1 password2 password3 plugin-dir port:P prompt protocol socket:S ssl-ca ssl-capath ssl-cert ssl-cipher ssl-crl ssl-crlpath ssl-key ssl-mode tls-ciphersuites tls-version user:u",
    "auto-rehash batch binary-as-hex binary-mode column-names column-type-info comments compress debug-info enable-cleartext-plugin force help html ignore-spaces line-numbers local-infile named-commands no-auto-rehash no-defaults no-login-paths one-database quick raw reconnect silent skip-column-names skip-reconnect skip-ssl table unbuffered verbose version vertical wait xml", "AbBCfHiLNnqrstTvVwX?"),
  sqlite3: options("alg cmd escape hexkey init key maxsize newline nonce nullvalue screenwidth separator textkey vfs",
    "append ascii bail batch box column csv deserialize echo header headers help html ifexists interactive json line list markdown nofollow noheader noheaders noinit readonly safe quote stats table tabs version zip"),
  "clickhouse-client": options("config:C config-file:c connection database:d format history_file host:h input_format output_format password:p port queries-file query:q user:u",
    "echo help ignore-error multiquery multiline no-highlight print-profile-events progress secure stacktrace time verbose vertical version", "mnVs?"),
};
const envKeys: Record<string, RegExp> = {psql: /^(?:PGHOST|PGHOSTADDR|PGSERVICE|PGSERVICEFILE|PSQLRC)=/,
  usql: /^USQLRC=/, mysql: /^(?:MYSQL_HOST|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/, "clickhouse-client": /^CLICKHOUSE_HOST=/};
const profile = /^(?:PGSERVICE(?:FILE)?|PSQLRC|USQLRC|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/;
const profileOption = /^(?:config(?:-file)?|connection|defaults(?:-extra)?-file|defaults-group-suffix|login-path|dns-srv-name)$/;

function sqlitePath(value: string) {
  if (value.startsWith("file:")) {
    try { value = decodeURIComponent(value.slice(5).split("?")[0].replace(/^\/\/localhost(?=\/)/i, "")); }
    catch { return value; }
  }
  return value && value !== "-" && value !== ":memory:" ? value : undefined;
}

function sqliteTargets(queries: string[]) {
  const paths: string[] = [];
  for (const query of queries) for (const [, name, operands] of query.matchAll(/^\.(\w+)\b([^\r\n]*)/gm)) {
    if (!["open", "save", "backup", "output", "once", "trace"].some(command => command.startsWith(name))) continue;
    for (const value of operands.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
      if (/^[-|]/.test(value)) continue;
      if (value.startsWith('"') && value.includes("\\")) throw Error("无法确定 SQLite 输出或打开目标");
      const path = sqlitePath(value.replace(/^(["'])(.*)\1$/, "$2"));
      if (path) paths.push(path);
    }
  }
  return paths;
}

function explicitUri(value: string) {
  if (!/^(?:postgres(?:ql)?|clickhouse):\/\//i.test(value)) return false;
  try {
    const uri = new URL(value);
    return !!uri.hostname && !["host", "hostaddr", "service"].some(key => uri.searchParams.has(key));
  } catch { return false; }
}

export function sqlClientInput(call: ShellInvocation) {
  const {prefix: {bin, args, ambiguous}, redirs, words} = call;
  if (!bin || !Object.hasOwn(clients, bin)) return null;
  const config = clients[bin as keyof typeof clients];
  const sqlite = bin === "sqlite3", mysql = bin === "mysql", clickhouse = bin === "clickhouse-client";
  const meta = bin === "psql" || bin === "usql";
  const queries: string[] = [], files: string[] = [], connections: string[] = [];
  let batch = false, literalHost = false, opaque = false, unsafe = ambiguous, list = false;
  const end = args.indexOf("--");
  const argv = args.map((arg, i) => {
    if (end >= 0 && i >= end) return arg;
    if (sqlite && /^-[^-]/.test(arg)) return "-" + arg;
    return (mysql && /^(?:-p|--password[123]?)$/.test(arg) ||
      clickhouse && /^(?:-p|--password)$/.test(arg) && (!args[i + 1] || args[i + 1].startsWith("-"))) ? arg + "=" : arg;
  });
  const {tokens, positionals} = parseArgs({args: argv, options: config, strict: false, tokens: true});
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const {name, rawName} = token;
    const value = token.inlineValue && !rawName.startsWith("--") ? token.value?.replace(/^=/, "") : token.value;
    if (!Object.hasOwn(config, name) || config[name].type === "string" && value === undefined) { opaque = unsafe = true; continue; }
    if (meta && (name === "list" || name === "l")) list = true;
    if (name === "single-line" || name === "S" || name === "vfs" || name === "output" && value?.startsWith("|")) unsafe = true;
    if (value === undefined) continue;
    if (name === "host") literalHost ||= !!value && normalizeDbHosts(value).every(h => /^[\w.:[\]-]+$/.test(h) && !h.startsWith("-"));
    if (name === "host" || name === "dbname" || profileOption.test(name)) connections.push(value);
    if (profileOption.test(name)) opaque = true;
    if (/^(?:command|execute|query|cmd|init-command(?:-add)?)$/.test(name)) queries.push(value);
    if (/^(?:file|queries-file|init)$/.test(name)) files.push(value);
    batch ||= /^(?:command|execute|query|file|queries-file)$/.test(name);
  }
  const first = positionals[0] ?? "";
  if (first && (meta || sqlite || mysql && /^mysql:/i.test(first) || clickhouse && /^clickhouse:/i.test(first)))
    connections.push(positionals.shift()!);
  if ((sqlite || clickhouse) && positionals.length) { queries.push(...positionals); batch = true; }
  const readStdin = !batch && !list || files.includes("-");
  const stdin = readStdin ? staticStdin(call) : undefined;
  const unknownStdin = stdin === null;
  if (typeof stdin === "string") queries.push(stdin);
  if (unknownStdin && call.stdin.redirect?.op === Redir.RdrIn && call.stdin.redirect.target?.value)
    files.push(call.stdin.redirect.target.value);
  const dynamic = words.slice(-args.length - 1).some(word => word.hasExpansion);
  opaque ||= connections.some(value => /(?:^|[?&\s])(?:service|hostaddr)\s*=/i.test(value));
  const explicitHost = !dynamic && !opaque && (literalHost || connections.some(explicitUri));
  const settings = call.inheritedDbSettings.filter(setting => envKeys[bin]?.test(setting) && !setting.endsWith("="));
  const effectiveSettings = explicitHost ? settings.filter(setting => setting.startsWith("PGHOSTADDR=")) : settings;
  const unknownConnection = opaque || settings.some(setting => profile.test(setting)) || effectiveSettings.some(setting => /[$`]/.test(setting));
  const scheme = /^([a-z0-9]+)(?:\+\w+)?:/i.exec(connections.at(-1) ?? "")?.[1].toLowerCase();
  const driver = bin === "usql" ? scheme ?? "" : bin;
  const dialects: Record<string, SqlDialect> = {psql: "postgres", postgres: "postgres", postgresql: "postgres", pg: "postgres",
    mysql: "mysql", mariadb: "mysql", sqlite: "sqlite", sqlite3: "sqlite", clickhouse: "clickhouse", "clickhouse-client": "clickhouse"};
  const dialect = Object.hasOwn(dialects, driver) ? dialects[driver] : "generic";
  const payloads = queries.map(query => classifySql(query, dialect, meta));
  const inputs = files.filter(path => path !== "-");
  const extraInput = redirs.some(({fd, op}) => fd !== "0" && [Redir.RdrIn, Redir.RdrInOut, Redir.DplIn].some(kind => kind === op));
  const classification: SqlClassification = payloads.find(result => !result.readOnly) ?? {
    verb: list ? "\\l" : undefined, ...payloads.find(result => result.verb),
    readOnly: !unsafe && !dynamic && !extraInput && !inputs.length && (!readStdin || typeof stdin === "string"),
  };
  return {files: inputs, unknownStdin, connections, settings, effectiveSettings, explicitHost, unknownConnection, dynamic, classification,
    database: sqlite ? sqlitePath(first) : undefined, sqliteTargets: sqlite && !classification.readOnly ? sqliteTargets(queries) : []};
}
