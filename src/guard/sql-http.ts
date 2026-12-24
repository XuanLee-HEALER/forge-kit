import { normalizeDbHosts } from "../shared/db-host";
import { RedirOperator as Redir } from "sh-syntax/sync";
import { migrationCredentialUri, migrationMatches, migrationUriOptionsAreSafe } from "./db-migration";
import { resolveGitDirFlags } from "../git/git-cmd";
import {
  inspectShell,
  originalShellCall,
  staticStdin,
  type ShellInvocation,
} from "../command-analysis/shell-ast";
import { redactSecrets } from "../shared/redact";
import { callWords } from "../command-analysis/shell-words";
import { classifySql } from "../command-analysis/sql";
import { sqlClientInput, sqlDiagnosticHost } from "../command-analysis/sql-client";
import { checkApprovedSqlRunbook, type ApprovedRunbookEntry } from "./runbook-state";

const httpClients = new Set(["curl", "wget", "http", "https"]);
export function isHttpWriteCommand(cmd: string | ShellInvocation[]): boolean {
  return (typeof cmd === "string" ? inspectShell(cmd, process.cwd()) : cmd).some(httpWrite);
}

function httpWrite(call: ShellInvocation): boolean {
  const {
    prefix: { bin, args },
    stdin,
  } = call;
  if (!bin || !httpClients.has(bin)) return false;
  if (
    /^https?$/.test(bin) &&
    !args.some((a) => /^(GET|HEAD|OPTIONS)$/i.test(a)) &&
    (stdin.redirect || stdin.pipeline || stdin.unknown || args.some((a) => /^[\w.-]+(?::?=(?!=)|@)/.test(a)))
  )
    return true;
  for (const [i, arg] of args.entries()) {
    if (/:8123\b|[?&]query=/i.test(arg) || queryParameters(arg)?.length) return true;
    if (bin === "curl" && /^(?:-[fsSsvkLqI]*[dFT]|--(?:data|form|upload-file|json)\b)/.test(arg)) return true;
    if (bin === "wget" && /^--(?:post|body)-(?:data|file)\b/.test(arg)) return true;
    const methodFlag = /^(?:-[fsSsvkLqI]*X|--request=?|--method=?)(.*)$/.exec(arg);
    const method = methodFlag && (methodFlag[1] || args[i + 1]);
    if (method && !/^(GET|HEAD|OPTIONS)$/i.test(method)) return true;
    if (/^https?$/.test(bin) && /^(POST|PUT|PATCH|DELETE)$/i.test(arg)) return true;
  }
  return false;
}

const inputFileOps: ReadonlySet<number> = new Set([Redir.RdrIn, Redir.RdrInOut, Redir.DplIn]);
const unknownTarget = "物理保险丝：无法确定 prod 数据库写入目标与输入。";
const connectionOverrides =
  /^(?:PGHOSTADDR|PGSERVICE|PGSERVICEFILE|PSQLRC|USQLRC|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/;

function fixedCredentialDestination(
  call: ShellInvocation,
  sql: NonNullable<ReturnType<typeof sqlClientInput>>,
  workbenchRoot: string,
) {
  const { prefix, stdin } = call;
  const original = originalShellCall(call);
  // The classic MySQL client accepts a positional database name rather than a connection URI.
  if (
    (prefix.bin !== "psql" && prefix.bin !== "usql") ||
    original?.node.cmd?.type !== "CallExpr" ||
    call.functionInvocation ||
    sql.connectionProfile ||
    call.inheritedDbSettings.some((setting) => connectionOverrides.test(setting) || /[$`]/.test(setting)) ||
    stdin.unknown ||
    (stdin.pipeline && staticStdin(call) === null) ||
    [...call.redirs, stdin.redirect].some(
      (redir) => redir?.target?.hasExpansion || redir?.heredoc?.hasExpansion,
    )
  )
    return;

  // The outer shell expands credentials before an env wrapper changes directory.
  const resolvedCwds = call.cwds.map((cwd) => resolveGitDirFlags(cwd, prefix.dirs, true));
  // With an explicit psql dbname, a positional argument can instead supply the username.
  const namedDatabases = sql.databaseArgs.filter((argument) => !argument.positional);
  const hasNamedPsqlDatabase = prefix.bin === "psql" && namedDatabases.length > 0;
  if (
    hasNamedPsqlDatabase &&
    sql.databaseArgs.some(({ positional, value }) => positional && /[:=]/.test(value))
  )
    return;
  const [databaseArg, extraDatabaseArg] = hasNamedPsqlDatabase ? namedDatabases : sql.databaseArgs;
  if (!databaseArg || extraDatabaseArg || databaseArg.inline) return;
  // usql reads its connection URI from the first positional argument.
  if (prefix.bin === "usql" && !databaseArg.positional) return;
  const argvStart = call.words.length - prefix.args.length;
  const word = call.words[argvStart + databaseArg.index];
  if (
    !word?.hasExpansion ||
    callWords(original.node.cmd, original.source).some(
      (other) => other.hasExpansion && other.start !== word.start,
    )
  )
    return;
  const database = migrationCredentialUri(
    call,
    workbenchRoot,
    [...call.cwds, ...resolvedCwds],
    databaseArg.value,
    word,
  );
  const supportedUri = prefix.bin === "psql" ? /^postgres(?:ql)?:\/\// : /^(?:postgres(?:ql)?|mysql):\/\//;
  if (!database || !supportedUri.test(database) || /[\s#]/.test(database)) return;
  const uri = URL.parse(database);
  if (!uri || uri.username !== "credential" || !migrationUriOptionsAreSafe(database, uri)) return;
  return sqlDiagnosticHost({ ...sql, databases: [database] }, () => undefined);
}

function productionHost(prodHosts: string[], selectors: string[], settings: string[]) {
  const literal = selectors
    .join(" ")
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .toLowerCase();
  const hosts = settings.flatMap((setting) => normalizeDbHosts(setting.slice(setting.indexOf("=") + 1)));
  return prodHosts.find((h) => literal.includes(h) || hosts.includes(h));
}

function queryParameters(arg: string): string[] | undefined {
  if (!/^https?:\/\//i.test(arg)) return;
  try {
    return new URL(arg).searchParams.getAll("query");
  } catch {
    return;
  }
}

function literalHttpRead(bin: string, args: string[]): boolean {
  if (bin !== "curl") return false;
  const payloads: string[] = [];
  let urls = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^https?:\/\//i.test(arg)) {
      const values = queryParameters(arg);
      if (!values) return false;
      urls++;
      payloads.push(...values);
    } else if (/^(?:-d|--data(?:-raw|-binary)?)$/.test(arg)) {
      const value = args[++i];
      if (!value || value.startsWith("@")) return false;
      payloads.push(value);
    } else if (arg.startsWith("--data-binary=")) payloads.push(arg.slice("--data-binary=".length));
    else if (arg === "-H" || arg === "--header") {
      if (!/^Content-Type:\s*[\w.+/-]+(?:\s*;\s*charset=[\w-]+)?$/i.test(args[++i] ?? "")) return false;
    } else if (arg === "-X" || arg === "--request") {
      if (!/^(GET|POST)$/i.test(args[++i] ?? "")) return false;
    } else if (!/^-[fsSkL]+$/.test(arg)) return false;
  }
  return (
    urls === 1 &&
    payloads.length === 1 &&
    !!payloads[0].trim() &&
    classifySql(payloads[0], "clickhouse").readOnly
  );
}

export function checkProdDb(
  cmd: string | ShellInvocation[],
  prodHosts: string[],
  toolWorkdir = process.cwd(),
  approvedRunbooks: ApprovedRunbookEntry[] | (() => ApprovedRunbookEntry[]) = [],
  workbenchRoot = toolWorkdir,
): string | null {
  if (!prodHosts.length) return null;
  const hosts = prodHosts.flatMap(normalizeDbHosts).filter(Boolean);
  const commands = typeof cmd === "string" ? inspectShell(cmd, toolWorkdir) : cmd;
  let approved: ApprovedRunbookEntry[] | undefined;
  for (const call of commands) {
    const {
      prefix: { bin, args, dirs, ambiguous },
      words,
      redirs,
      stdin,
    } = call;
    if (!bin) continue;
    if (httpClients.has(bin)) {
      if (ambiguous) return unknownTarget;
      const host = productionHost(hosts, args, []);
      const dynamic = words.slice(words.length - args.length - 1).some((word) => word.hasExpansion);
      if (!host && dynamic && httpWrite(call)) return unknownTarget;
      if (host && (dynamic || (httpWrite(call) && !literalHttpRead(bin, args))))
        return "物理保险丝：检测到向 prod 数据库 (" + redactSecrets(host) + ") 发送写请求。";
      continue;
    }
    const sql = sqlClientInput(call);
    if (!sql) continue;
    if (ambiguous) return unknownTarget;
    const fileInput = !!sql.files.length || sql.unknownStdin || redirs.some((r) => inputFileOps.has(r.op));
    // File-backed migrations retain the existing fuse for ambiguous shell selectors.
    const selectors = fileInput && !sql.explicitHost ? words.map((word) => word.value) : sql.connections;
    const host = productionHost(hosts, selectors, sql.effectiveSettings);
    if (!host) {
      if (sql.unknownConnection) return unknownTarget;
      if (sql.dynamic) {
        const exact = fixedCredentialDestination(call, sql, workbenchRoot);
        if (!exact || normalizeDbHosts(exact).some((candidate) => hosts.includes(candidate)))
          return unknownTarget;
      }
      continue;
    }
    const destination = "物理保险丝：连接 prod 数据库 (" + redactSecrets(host) + ") 且";
    if (sql.classification.write) return destination + "包含写操作关键字 " + sql.classification.write;
    if (fileInput && (!sql.classification.readOnly || sql.files.length)) {
      approved ??= typeof approvedRunbooks === "function" ? approvedRunbooks() : approvedRunbooks;
      if (
        !stdin.pipeline &&
        !stdin.indirect &&
        !stdin.redirect?.heredoc &&
        stdin.redirect?.op !== Redir.WordHdoc &&
        !sql.settings.some((setting) => /^(?:PGHOSTADDR|PGSERVICE|PGSERVICEFILE)=.+/.test(setting)) &&
        call.cwds.every(
          (cwd) =>
            cwd &&
            approved!.some(
              (r) =>
                r.actions.sql_files?.length &&
                migrationMatches(call, workbenchRoot, resolveGitDirFlags(cwd, dirs) ?? cwd, r, hosts) &&
                checkApprovedSqlRunbook(workbenchRoot, r),
            ),
        )
      )
        continue;
      const exact = sqlDiagnosticHost(sql, (database) =>
        migrationCredentialUri(
          call,
          workbenchRoot,
          call.cwds.map((cwd) => cwd && (resolveGitDirFlags(cwd, dirs) ?? cwd)),
          database,
        ),
      );
      const exactProdHost = exact && hosts.includes(exact) ? exact : undefined;
      const fileDestination = exactProdHost
        ? "物理保险丝：连接 prod 数据库 (" + redactSecrets(exactProdHost) + ") 且"
        : destination;
      if (
        exactProdHost &&
        approved.some(({ actions }) =>
          actions.sql_files?.some((file) => normalizeDbHosts(file.host).includes(exactProdHost)),
        )
      )
        return (
          fileDestination +
          " SQL 来自文件或标准输入。已找到已批准的 Runbook，但当前命令参数、文件路径/SHA256 或连接 URI 参数与批准单不匹配。"
        );
      return fileDestination + " SQL 来自文件或标准输入，请先批准对应 Runbook。";
    }
    if (sql.unknownConnection || !sql.classification.readOnly) return unknownTarget;
  }
  return null;
}
