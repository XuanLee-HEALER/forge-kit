import { normalizeDbHosts } from "../config";
import { RedirOperator as Redir } from "sh-syntax/sync";
import { migrationMatches } from "../db-migration";
import { resolveGitDirFlags } from "../shared/git-cmd";
import { inspectShell, type ShellInvocation } from "../shared/shell-ast";
import { redactSecrets } from "../shared/redact";
import { classifySql } from "../shared/sql";
import { sqlClientInput } from "../shared/sql-client";
import { type ApprovedRunbookEntry } from "./runbook-state";

const httpClients = new Set(["curl", "wget", "http", "https"]);
export function isHttpWriteCommand(cmd: string | ShellInvocation[]): boolean {
  return (typeof cmd === "string" ? inspectShell(cmd, process.cwd()) : cmd).some(httpWrite);
}

function httpWrite(call: ShellInvocation): boolean {
  const {prefix: {bin, args}, stdin} = call;
  if (!bin || !httpClients.has(bin)) return false;
  if (/^https?$/.test(bin) && !args.some(a => /^(GET|HEAD|OPTIONS)$/i.test(a)) &&
      (stdin.redirect || stdin.pipeline || stdin.unknown || args.some(a => /^[\w.-]+(?::?=(?!=)|@)/.test(a)))) return true;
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

function clientConnectionSettings(bin: string, settings: string[]): string[] {
  const prefix = bin === "psql" ? /^(?:PGHOST|PGHOSTADDR|PGSERVICE|PGSERVICEFILE|PSQLRC)=/ :
    bin === "usql" ? /^USQLRC=/ : bin === "mysql" ? /^(?:MYSQL_HOST|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/ :
    bin === "clickhouse-client" ? /^CLICKHOUSE_HOST=/ : null;
  return prefix ? settings.filter(setting => prefix.test(setting) && !setting.endsWith("=")) : [];
}

const opaqueSetting = /^(?:PGSERVICE(?:FILE)?|PSQLRC|USQLRC|MYSQL_HOME|MYSQL_GROUP_SUFFIX|MYSQL_TEST_LOGIN_FILE)=/;
const inputFileOps: ReadonlySet<number> = new Set([Redir.RdrIn, Redir.RdrInOut, Redir.DplIn]);
const unknownTarget = "物理保险丝：无法确定 prod 数据库写入目标与输入。";

function explicitHost(input: NonNullable<ReturnType<typeof sqlClientInput>>) {
  if (input.dynamic || input.unknownConnection) return false;
  if (input.hosts.some(value => !!value && normalizeDbHosts(value).every(h => /^[\w.:[\]-]+$/.test(h) && !h.startsWith("-"))))
    return true;
  return input.connections.some(value => {
    if (!/^(?:postgres(?:ql)?|clickhouse):\/\//i.test(value)) return false;
    try {
      const uri = new URL(value);
      return !!uri.hostname && !["host", "service", "hostaddr"].some(key => uri.searchParams.has(key));
    } catch { return false; }
  });
}

function productionHost(prodHosts: string[], selectors: string[], settings: string[]) {
  const literal = selectors.join(" ").replace(/%([0-9a-f]{2})/gi, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))).toLowerCase();
  const hosts = settings.flatMap(setting => normalizeDbHosts(setting.slice(setting.indexOf("=") + 1)));
  return prodHosts.find(h => literal.includes(h) || hosts.includes(h));
}

function queryParameters(arg: string): string[] | undefined {
  if (!/^https?:\/\//i.test(arg)) return;
  try { return new URL(arg).searchParams.getAll("query"); } catch { return; }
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
  return urls === 1 && payloads.length === 1 && !!payloads[0].trim() && classifySql(payloads[0], "clickhouse").readOnly;
}

export function checkProdDb(cmd: string | ShellInvocation[], prodHosts: string[], toolWorkdir = process.cwd(),
  approvedRunbooks: ApprovedRunbookEntry[] | (() => ApprovedRunbookEntry[]) = [], workbenchRoot = toolWorkdir): string | null {
  if (!prodHosts.length) return null;
  const hosts = prodHosts.flatMap(normalizeDbHosts).filter(Boolean);
  const commands = typeof cmd === "string" ? inspectShell(cmd, toolWorkdir) : cmd;
  let approved: ApprovedRunbookEntry[] | undefined;
  for (const call of commands) {
    const {prefix: {bin, args, dirs, ambiguous}, words, redirs, stdin} = call;
    if (!bin) continue;
    if (httpClients.has(bin)) {
      if (ambiguous) return unknownTarget;
      const host = productionHost(hosts, args, []);
      const dynamic = words.slice(words.length - args.length - 1).some(word => word.hasExpansion);
      if (!host && dynamic && httpWrite(call)) return unknownTarget;
      if (host && (dynamic || httpWrite(call) && !literalHttpRead(bin, args)))
        return "物理保险丝：检测到向 prod 数据库 (" + redactSecrets(host) + ") 发送写请求。";
      continue;
    }
    const sql = sqlClientInput(call);
    if (!sql) continue;
    if (ambiguous) return unknownTarget;
    const settings = clientConnectionSettings(bin, call.inheritedDbSettings);
    const fileInput = !!sql.files.length || sql.unknownStdin || redirs.some(r => inputFileOps.has(r.op));
    const explicit = explicitHost(sql);
    // File-backed migrations retain the existing fuse for ambiguous shell selectors.
    const selectors = fileInput && !explicit ? words.map(word => word.value) : sql.connections;
    const effective = settings.filter(setting => !explicit || setting.startsWith("PGHOSTADDR="));
    const host = productionHost(hosts, selectors, effective);
    const uncertain = sql.unknownConnection || settings.some(setting => opaqueSetting.test(setting) || /[$`]/.test(setting));
    if (!host) {
      if (uncertain || sql.dynamic) return unknownTarget;
      continue;
    }
    const destination = "物理保险丝：连接 prod 数据库 (" + redactSecrets(host) + ") 且";
    if (sql.classification.write) return destination + "包含写操作关键字 " + sql.classification.write;
    if (fileInput && (!sql.classification.readOnly || sql.files.length)) {
      approved ??= typeof approvedRunbooks === "function" ? approvedRunbooks() : approvedRunbooks;
      if (!stdin.pipeline && !stdin.indirect && !stdin.redirect?.heredoc && stdin.redirect?.op !== Redir.WordHdoc &&
          !settings.some(setting => /^(?:PGHOSTADDR|PGSERVICE|PGSERVICEFILE)=.+/.test(setting)) &&
          call.cwds.every(cwd => cwd && approved!.some(r =>
            migrationMatches(call, workbenchRoot, resolveGitDirFlags(cwd, dirs) ?? cwd, r, hosts)))) continue;
      return destination + " SQL 来自文件或标准输入，请先批准对应 Runbook。";
    }
    if (uncertain || !sql.classification.readOnly) return unknownTarget;
  }
  return null;
}
