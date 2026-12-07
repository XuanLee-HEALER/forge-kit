import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { RedirOperator as Redir } from "sh-syntax/sync";
import { normalizeDbHosts } from "../config";
import { staticStdin, type ShellInvocation } from "./shell-ast";
import { classifySql, type SqlDialect } from "./sql";

function client(
  dialect: SqlDialect,
  env: RegExp | undefined,
  valued: string,
  flags: string,
  shortFlags = "",
) {
  const entries = (list: string, type: "string" | "boolean") =>
    list
      .split(" ")
      .filter(Boolean)
      .map((entry) => {
        const [name, short] = entry.split(":");
        return [name, short ? { type, short } : { type }] as const;
      });
  const options = Object.fromEntries<ParseArgsOptionsConfig[string]>([
    ...entries(valued, "string"),
    ...entries(flags + " " + [...shortFlags].map((s) => s + ":" + s).join(" "), "boolean"),
  ]);
  return { dialect, env, options };
}

const table = "field-separator:F record-separator:R pset:P table-attr:T output:o";
const tableFlags =
  "csv no-align html quiet tuples-only expanded field-separator-zero record-separator-zero password no-password list";
const clients = {
  psql: client(
    "postgres",
    /^(?:PGHOST|PGHOSTADDR|PGSERVICE|PGSERVICEFILE|PSQLRC)=/,
    table + " command:c dbname:d file:f host:h log-file:L port:p username:U set:v variable",
    tableFlags +
      " echo-all echo-errors echo-hidden echo-queries help no-psqlrc no-readline single-step single-line single-transaction version",
    "01aAbeEHlnqSstVwWxXz?",
  ),
  usql: client(
    "generic",
    /^USQLRC=/,
    table + " command:c dbname:d file:f set:v variable",
    tableFlags +
      " echo-hidden help json markdown no-init no-rc no-usqlrc no-readline single-transaction version vertical",
    "01aAbCeEGHJlMqtVwWxXz?",
  ),
  mysql: client(
    "mysql",
    /^(?:MYSQL_HOST|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/,
    "character-sets-dir connect-timeout database:D default-auth default-character-set defaults-extra-file defaults-file defaults-group-suffix dns-srv-name execute:e host:h init-command init-command-add load-data-local-dir login-path max-allowed-packet net-buffer-length password:p password1 password2 password3 plugin-dir port:P prompt protocol socket:S ssl-ca ssl-capath ssl-cert ssl-cipher ssl-crl ssl-crlpath ssl-key ssl-mode tls-ciphersuites tls-version user:u",
    "auto-rehash batch binary-as-hex binary-mode column-names column-type-info comments compress debug-info enable-cleartext-plugin force help html ignore-spaces line-numbers local-infile named-commands no-auto-rehash no-defaults no-login-paths one-database quick raw reconnect silent skip-column-names skip-reconnect skip-ssl table unbuffered verbose version vertical wait xml",
    "AbBCfHiLNnqrstTvVwX?",
  ),
  sqlite3: client(
    "sqlite",
    undefined,
    "alg cmd escape hexkey init key maxsize newline nonce nullvalue screenwidth separator textkey vfs",
    "append ascii bail batch box column csv deserialize echo header headers help html ifexists interactive json line list markdown nofollow noheader noheaders noinit readonly safe quote stats table tabs version zip",
  ),
  "clickhouse-client": client(
    "clickhouse",
    /^CLICKHOUSE_HOST=/,
    "config:C config-file:c connection database:d format history_file host:h input_format output_format password:p port queries-file query:q user:u",
    "echo help ignore-error multiquery multiline no-highlight print-profile-events progress secure stacktrace time verbose vertical version",
    "mnVs?",
  ),
};
const schemes: Record<string, SqlDialect> = {
  postgres: "postgres",
  postgresql: "postgres",
  pg: "postgres",
  mysql: "mysql",
  mariadb: "mysql",
  sqlite: "sqlite",
  sqlite3: "sqlite",
  clickhouse: "clickhouse",
};
const profile = /^(?:PGSERVICE(?:FILE)?|PSQLRC|USQLRC|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/;
const payloadOption =
  /^(?:(?<execute>command|execute|query)|(?<query>cmd|init-command(?:-add)?)|(?<script>file|queries-file)|(?<init>init))$/;
const profileOption =
  /^(?:config(?:-file)?|connection|defaults(?:-extra)?-file|defaults-group-suffix|login-path|dns-srv-name)$/;

function sqlitePath(value: string) {
  if (value.startsWith("file:")) {
    try {
      value = decodeURIComponent(
        value
          .slice(5)
          .split("?")[0]
          .replace(/^\/\/localhost(?=\/)/i, ""),
      );
    } catch {
      return value;
    }
  }
  return value && value !== "-" && value !== ":memory:" ? value : undefined;
}

function sqliteTargets(queries: string[]) {
  const paths: string[] = [];
  for (const query of queries)
    for (const [, name, operands] of query.matchAll(/^\.(\w+)\b([^\r\n]*)/gm)) {
      if (!["open", "save", "backup", "output", "once", "trace"].some((command) => command.startsWith(name)))
        continue;
      for (const value of operands.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
        if (/^[-|]/.test(value)) continue;
        if (value.startsWith('"') && value.includes("\\")) throw new Error("无法确定 SQLite 输出或打开目标");
        const path = sqlitePath(value.replace(/^(["'])(.*)\1$/, "$2"));
        if (path) paths.push(path);
      }
    }
  return paths;
}

function explicitUri(value: string) {
  if (!/^(?:postgres(?:ql)?|clickhouse):\/\//i.test(value) || !URL.canParse(value)) return false;
  const uri = new URL(value);
  return !!uri.hostname && !["host", "hostaddr", "service"].some((key) => uri.searchParams.has(key));
}

function literalHosts(value: string) {
  const hosts = normalizeDbHosts(value);
  return hosts.every((host) => /^(?!-)[\w.:[\]-]+$/.test(host)) ? hosts : [];
}

export function sqlDiagnosticHost(
  sql: NonNullable<ReturnType<typeof sqlClientInput>>,
  credentialUri: (database: string) => string | undefined,
) {
  const { hostOption, databases, settings, connectionProfile } = sql;
  if (connectionProfile) return;
  const hosts = hostOption === undefined ? [] : literalHosts(hostOption);
  if (hostOption !== undefined && !hosts.length) return;
  for (const database of databases) {
    if (!database.includes("://")) {
      // Libpq also accepts keyword connection strings with their own destination.
      if (database.includes("=")) return;
      continue;
    }
    if (!/^(?:postgres(?:ql)?|mysql|clickhouse):\/\//i.test(database)) return;
    try {
      const input = /[$\x60]/.test(database) ? credentialUri(database) : database;
      if (!input) return;
      const uri = new URL(input);
      if (["host", "hostaddr", "service"].some((key) => uri.searchParams.has(key))) return;
      const authority = literalHosts(decodeURIComponent(uri.hostname));
      if (!authority.length) return;
      hosts.push(...authority);
    } catch {
      return;
    }
  }

  const hasExplicitHost = hosts.length > 0;
  for (const setting of settings) {
    if (!/^(?:PGHOSTADDR|PGHOST|MYSQL_HOST|CLICKHOUSE_HOST)=/.test(setting)) continue;
    if (hasExplicitHost && !setting.startsWith("PGHOSTADDR=")) continue;
    const inherited = literalHosts(setting.slice(setting.indexOf("=") + 1));
    if (!inherited.length) return;
    hosts.push(...inherited);
  }
  const [host] = hosts;
  return hosts.every((candidate) => candidate === host) ? host : undefined;
}

export function sqlClientInput(call: ShellInvocation) {
  const {
    prefix: { bin, args, ambiguous },
    redirs,
    words,
  } = call;
  if (!bin || !Object.hasOwn(clients, bin)) return null;
  const { options, dialect: fixedDialect, env } = clients[bin as keyof typeof clients];
  const sqlite = bin === "sqlite3",
    mysql = bin === "mysql",
    clickhouse = bin === "clickhouse-client";
  const meta = bin === "psql" || bin === "usql";
  const queries: string[] = [],
    files: string[] = [],
    connections: string[] = [],
    databaseArgs: { value: string; index: number; inline: boolean }[] = [];
  let hostOption: string | undefined;
  let batch = false,
    literalHost = false,
    connectionProfile = false,
    alternateTransport = false,
    opaque = false,
    unsafe = ambiguous,
    list = false;
  const end = args.indexOf("--");
  const argv = args.map((arg, i) => {
    if (end >= 0 && i >= end) return arg;
    if (sqlite && /^-[^-]/.test(arg)) return "-" + arg;
    return (mysql && /^(?:-p|--password[123]?)$/.test(arg)) ||
      (clickhouse && /^(?:-p|--password)$/.test(arg) && (!args[i + 1] || args[i + 1].startsWith("-")))
      ? arg + "="
      : arg;
  });
  const { tokens, positionals } = parseArgs({ args: argv, options, strict: false, tokens: true });
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const { name, rawName } = token;
    const value =
      token.inlineValue && !rawName.startsWith("--") ? token.value?.replace(/^=/, "") : token.value;
    if (!Object.hasOwn(options, name) || (options[name].type === "string" && value === undefined)) {
      opaque = unsafe = true;
      continue;
    }
    if (meta && (name === "list" || name === "l")) list = true;
    if (
      name === "single-line" ||
      name === "S" ||
      name === "vfs" ||
      (name === "output" && value?.startsWith("|"))
    )
      unsafe = true;
    if (value === undefined) continue;
    const payload = payloadOption.exec(name)?.groups;
    const external = profileOption.test(name);
    if (name === "host") {
      hostOption = value;
      literalHost ||= literalHosts(value).length > 0;
    }
    if (name === "dbname")
      databaseArgs.push({
        value,
        index: token.index + (token.inlineValue ? 0 : 1),
        inline: !!token.inlineValue,
      });
    if (name === "host" || name === "dbname" || external) connections.push(value);
    connectionProfile ||= external;
    alternateTransport ||= mysql && (name === "socket" || (name === "protocol" && !/^tcp$/i.test(value)));
    opaque ||= external;
    if (!payload) continue;
    batch ||= !!(payload.execute || payload.script);
    (payload.execute || payload.query ? queries : files).push(value);
  }
  const first = positionals[0] ?? "";
  if (
    first &&
    (meta || sqlite || (mysql && /^mysql:/i.test(first)) || (clickhouse && /^clickhouse:/i.test(first)))
  ) {
    const positional = tokens.find((token) => token.kind === "positional");
    if (!sqlite && positional) databaseArgs.push({ value: first, index: positional.index, inline: false });
    connections.push(positionals.shift()!);
  }
  if ((sqlite || clickhouse) && positionals.length) {
    queries.push(...positionals);
    batch = true;
  }
  const readStdin = (!batch && !list) || files.includes("-");
  const stdin = readStdin ? staticStdin(call) : undefined;
  const unknownStdin = stdin === null;
  if (typeof stdin === "string") queries.push(stdin);
  if (unknownStdin && call.stdin.redirect?.op === Redir.RdrIn && call.stdin.redirect.target?.value)
    files.push(call.stdin.redirect.target.value);
  const dynamic = words.slice(-args.length - 1).some((word) => word.hasExpansion);
  opaque ||= connections.some((value) => /(?:^|[?&\s])(?:service|hostaddr)\s*=/i.test(value));
  const explicitHost = !dynamic && !opaque && (literalHost || connections.some(explicitUri));
  const settings = call.inheritedDbSettings.filter((setting) => env?.test(setting) && !setting.endsWith("="));
  const effectiveSettings = explicitHost
    ? settings.filter((setting) => setting.startsWith("PGHOSTADDR="))
    : settings;
  const inheritedProfile = settings.some((setting) => profile.test(setting));
  const unknownConnection =
    opaque || inheritedProfile || effectiveSettings.some((setting) => /[$`]/.test(setting));
  const scheme = /^([a-z0-9]+)(?:\+\w+)?:/i.exec(connections.at(-1) ?? "")?.[1].toLowerCase();
  const dialect = bin === "usql" && scheme && Object.hasOwn(schemes, scheme) ? schemes[scheme] : fixedDialect;
  const inputs = files.filter((path) => path !== "-");
  const extraInput = redirs.some(
    ({ fd, op }) => fd !== "0" && [Redir.RdrIn, Redir.RdrInOut, Redir.DplIn].some((kind) => kind === op),
  );
  const classification = classifySql(queries, dialect, meta);
  if (list && classification.readOnly) classification.verb ??= "\\l";
  classification.readOnly &&=
    !unsafe && !dynamic && !extraInput && !inputs.length && (!readStdin || typeof stdin === "string");
  return {
    files: inputs,
    unknownStdin,
    connections,
    settings,
    effectiveSettings,
    explicitHost,
    unknownConnection,
    dynamic,
    classification,
    hostOption,
    databases: databaseArgs.map(({ value }) => value),
    databaseArgs,
    alternateTransport,
    connectionProfile: connectionProfile || inheritedProfile,
    database: sqlite ? sqlitePath(first) : undefined,
    sqliteTargets: sqlite && !classification.readOnly ? sqliteTargets(queries) : [],
  };
}
