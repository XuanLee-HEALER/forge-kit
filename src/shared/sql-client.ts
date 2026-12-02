import { RedirOperator as Redir } from "sh-syntax/sync";
import { normalizeDbHosts } from "../config";
import { sqlClients, staticStdin, type ShellInvocation } from "./shell-ast";
import { classifySql, type SqlClassification, type SqlDialect } from "./sql";

type SqlInput = {
  unknownStdin: boolean;
  files: string[];
  connections: string[];
  settings: string[];
  effectiveSettings: string[];
  explicitHost: boolean;
  database?: string;
  unknownConnection: boolean;
  dynamic: boolean;
  sqliteTargets: string[];
  classification: SqlClassification;
};

type Options = {shortValues: string; shortFlags: string; values: Set<string>; flags: Set<string>};
const words = (s: string) => new Set(s.split(" "));
const tabularValues = "field-separator record-separator pset table-attr output";
const tabularFlags = "csv no-align html quiet tuples-only expanded field-separator-zero record-separator-zero password no-password list";
const options: Record<string, Options> = {
  psql: {
    shortValues: "cdfFhLopPRTUv", shortFlags: "01aAbeEHlnqSstVwWxXz?",
    values: words(tabularValues + " command dbname file host log-file port username set variable"),
    flags: words(tabularFlags + " echo-all echo-errors echo-hidden echo-queries help no-psqlrc no-readline single-step single-line single-transaction version"),
  },
  usql: {
    shortValues: "cdfFoPRTv", shortFlags: "01aAbCeEGHJlMqtVwWxXz?",
    values: words(tabularValues + " command dbname file set variable"),
    flags: words(tabularFlags + " echo-hidden help json markdown no-init no-rc no-usqlrc no-readline single-transaction version vertical"),
  },
  mysql: {
    shortValues: "DehPpSu", shortFlags: "AbBCfHiLNnqrsstTvVwX?",
    values: words("character-sets-dir connect-timeout database default-auth default-character-set defaults-extra-file defaults-file defaults-group-suffix dns-srv-name execute host init-command init-command-add load-data-local-dir login-path max-allowed-packet net-buffer-length password password1 password2 password3 plugin-dir port prompt protocol socket ssl-ca ssl-capath ssl-cert ssl-cipher ssl-crl ssl-crlpath ssl-key ssl-mode tls-ciphersuites tls-version user"),
    flags: words("auto-rehash batch binary-as-hex binary-mode column-names column-type-info comments compress debug-info enable-cleartext-plugin force help html ignore-spaces line-numbers local-infile named-commands no-auto-rehash no-defaults no-login-paths one-database quick raw reconnect silent skip-column-names skip-reconnect skip-ssl table unbuffered verbose version vertical wait xml"),
  },
  sqlite3: {
    shortValues: "", shortFlags: "",
    values: words("alg cmd escape hexkey init key maxsize newline nonce nullvalue screenwidth separator textkey vfs"),
    flags: words("append ascii bail batch box column csv deserialize echo header headers help html ifexists interactive json line list markdown nofollow noheader noheaders noinit readonly safe quote stats table tabs version zip"),
  },
  "clickhouse-client": {
    shortValues: "cCdhpqu", shortFlags: "mnVs?",
    values: words("config config-file connection database format history_file host input_format output_format password port queries-file query user"),
    flags: words("echo help ignore-error multiquery multiline no-highlight print-profile-events progress secure stacktrace time verbose vertical version"),
  },
};

const hostFlag = /^(?:host|h)$/;
const pgFamily = /^(?:psql|usql)$/;
const sqlite = "sqlite3";
const opaqueConnectionOptions = /^(?:config(?:-file)?|connection|defaults(?:-extra)?-file|defaults-group-suffix|login-path|dns-srv-name|C)$/;

const dbSettings: Record<string, RegExp> = {
  psql: /^(?:PGHOST|PGHOSTADDR|PGSERVICE|PGSERVICEFILE|PSQLRC)=/,
  usql: /^USQLRC=/,
  mysql: /^(?:MYSQL_HOST|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/,
  "clickhouse-client": /^CLICKHOUSE_HOST=/,
};
const opaqueSetting = /^(?:PGSERVICE(?:FILE)?|PSQLRC|USQLRC|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/;

function hasExplicitHost(hosts: string[], connections: string[]): boolean {
  if (hosts.some(value => !!value && normalizeDbHosts(value).every(h => /^[\w.:[\]-]+$/.test(h) && !h.startsWith("-"))))
    return true;
  return connections.some(value => {
    if (!/^(?:postgres(?:ql)?|clickhouse):\/\//i.test(value)) return false;
    try {
      const uri = new URL(value);
      return !!uri.hostname && !["host", "service", "hostaddr"].some(key => uri.searchParams.has(key));
    } catch { return false; }
  });
}

function sqlitePath(value: string): string | undefined {
  if (!value || value === "-" || value === ":memory:") return;
  if (!value.startsWith("file:")) return value;
  const [path] = value.slice(5).split("?");
  if (path === ":memory:") return;
  try { return decodeURIComponent(path.replace(/^\/\/localhost(?=\/)/i, "")); } catch { return value; }
}

function sqlitePaths(sql: string): string[] {
  // Dot commands are line-oriented. Consider quoted filenames and abbreviated
  // command names while keeping ordinary SQL on the shared lexing path.
  const paths: string[] = [];
  for (const match of sql.matchAll(/^\.(\w+)\b([^\r\n]*)/gm)) {
    const [, command, operands] = match;
    if (!["open", "save", "backup", "output", "once", "trace"].some(name => name.startsWith(command))) continue;
    const values = operands.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    for (const value of values) {
      if (/^[-|]/.test(value)) continue;
      if (value.startsWith('"') && value.includes("\\")) throw Error("无法确定 SQLite 输出或打开目标");
      const path = sqlitePath(value.replace(/^(["'])(.*)\1$/, "$2"));
      if (path) paths.push(path);
    }
  }
  return paths;
}

function dialect(bin: string, connections: string[]): SqlDialect {
  if (bin === "psql") return "postgres";
  if (bin === "mysql") return "mysql";
  if (bin === sqlite) return "sqlite";
  if (bin === "clickhouse-client") return "clickhouse";
  const connection = connections.at(-1) ?? "";
  if (/^(?:postgres(?:ql)?|pg)(?:\+\w+)?:/i.test(connection)) return "postgres";
  if (/^(?:mysql|mariadb)(?:\+\w+)?:/i.test(connection)) return "mysql";
  if (/^sqlite(?:3)?(?:\+\w+)?:/i.test(connection)) return "sqlite";
  if (/^clickhouse(?:\+\w+)?:/i.test(connection)) return "clickhouse";
  return "generic";
}

export function sqlClientInput(call: ShellInvocation): SqlInput | null {
  const {prefix: {bin, args, ambiguous}, redirs, words: argv} = call;
  if (!bin || !sqlClients.has(bin)) return null;
  const grammar = options[bin];
  const queries: string[] = [], files: string[] = [], connections: string[] = [], hosts: string[] = [], operands: string[] = [];
  const meta = pgFamily.test(bin);
  let unsafe = ambiguous, unknownConnection = false, batch = false, readStdin = false, list = false;
  const option = (flag: string, value: string) => {
    if (hostFlag.test(flag)) { hosts.push(value); connections.push(value); }
    else if (flag === "command" || flag === "execute" || flag === "query" ||
      (meta && flag === "c") || (bin === "mysql" && flag === "e") || (bin === "clickhouse-client" && flag === "q")) {
      queries.push(value);
      batch = true;
    } else if (flag === "init-command" || flag === "init-command-add" || flag === "cmd") queries.push(value);
    else if (flag === "file" || flag === "queries-file" || flag === "init" || meta && flag === "f") {
      if (value !== "-") files.push(value);
      else readStdin = true;
      batch ||= flag !== "init";
    } else if (meta && /^(?:d|dbname)$/.test(flag)) connections.push(value);
    else if (opaqueConnectionOptions.test(flag)) {
      unknownConnection = true;
      connections.push(value);
    } else if ((/^(?:o|output)$/.test(flag) && value.startsWith("|")) || bin === sqlite && flag === "vfs")
      unsafe = true;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { operands.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith("-") || arg === "-") { operands.push(arg); continue; }
    if (arg.startsWith("--") || bin === sqlite) {
      const eq = arg.indexOf("=");
      const flag = (eq === -1 ? arg : arg.slice(0, eq)).replace(/^-{1,2}/, "");
      if (bin === "mysql" && /^password[123]?$/.test(flag) ||
          bin === "clickhouse-client" && flag === "password" && eq === -1 &&
          (!args[i + 1] || args[i + 1].startsWith("-"))) continue;
      if (meta && flag === "list") list = true;
      if (grammar.values.has(flag)) {
        const value = eq !== -1 ? arg.slice(eq + 1) : args[++i];
        if (value === undefined) unsafe = true;
        else option(flag, value);
      } else if (!grammar.flags.has(flag)) unknownConnection = unsafe = true;
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j];
      if (bin === "mysql" && flag === "p") break;
      if (meta && flag === "l") list = true;
      if (bin === "psql" && flag === "S" || bin === "clickhouse-client" && flag === "p" && j + 1 === arg.length && !args[i + 1]) {
        unsafe = true;
        continue;
      }
      if (grammar.shortValues.includes(flag)) {
        if (bin === "clickhouse-client" && /^[cC]$/.test(flag)) unknownConnection = true;
        const value = arg.slice(j + 1) || args[++i];
        if (value === undefined) unsafe = true;
        else option(flag, value.replace(/^=/, ""));
        break;
      }
      if (!grammar.shortFlags.includes(flag)) unknownConnection = unsafe = true;
    }
  }
  if (meta && operands[0] || bin === "mysql" && /^mysql:/i.test(operands[0])) connections.push(operands[0]);
  if (bin === "clickhouse-client" && operands.length) {
    if (/^clickhouse:/i.test(operands[0])) connections.push(operands.shift()!);
    if (operands.length) { queries.push(...operands); batch = true; }
  }
  if (bin === sqlite) {
    if (operands[0]) connections.push(operands[0]);
    if (operands.length > 1) {
      queries.push(...operands.slice(1));
      batch = true;
    }
  }
  if (connections.some(value => /(?:^|[?&\s])(?:service|hostaddr)\s*=/i.test(value) && !hosts.includes(value)))
    unknownConnection = true;
  if (redirs.some(({op, fd}) => fd !== "0" && (op === Redir.RdrIn || op === Redir.RdrInOut || op === Redir.DplIn)))
    unsafe = true;
  const stdin = staticStdin(call);
  const actualStdin = !batch && !list || readStdin;
  const unknownStdin = actualStdin && stdin === null;
  if (actualStdin && typeof stdin === "string") queries.push(stdin);
  if (unknownStdin && call.stdin.redirect?.op === Redir.RdrIn && call.stdin.redirect.target?.value)
    files.push(call.stdin.redirect.target.value);
  const dynamic = argv.slice(Math.max(0, argv.length - args.length - 1)).some(word => word.hasExpansion);
  const settings = call.inheritedDbSettings.filter(setting => dbSettings[bin]?.test(setting) && !setting.endsWith("="));
  const explicitHost = !dynamic && !unknownConnection && hasExplicitHost(hosts, connections);
  const effectiveSettings = explicitHost ? settings.filter(setting => setting.startsWith("PGHOSTADDR=")) : settings;
  // Profiles can provide a host address or execute startup commands despite an explicit host.
  unknownConnection ||= settings.some(setting => opaqueSetting.test(setting)) ||
    effectiveSettings.some(setting => /[$`]/.test(setting));
  const database = bin === sqlite ? sqlitePath(operands[0] ?? "") : undefined;
  const sqlDialect = dialect(bin, connections);
  let classification: SqlClassification = {readOnly: !unsafe && !dynamic && !files.length &&
    (!actualStdin || typeof stdin === "string"), verb: list ? "\\l" : undefined};
  for (const query of queries) {
    const result = classifySql(query, sqlDialect, meta);
    if (!result.readOnly) { classification = result; break; }
    if (!classification.verb) classification = {...result, readOnly: classification.readOnly};
  }
  const sqliteTargets = bin === sqlite && !classification.readOnly ? queries.flatMap(sqlitePaths) : [];
  return {unknownStdin, files, connections, settings, effectiveSettings, explicitHost, database, sqliteTargets,
    unknownConnection, dynamic, classification};
}
