import { normalizeDbHosts } from "../config";
import { RedirOperator as Redir } from "sh-syntax/sync";
import { migrationMatches, psqlOption } from "../db-migration";
import { resolveGitDirFlags } from "../shared/git-cmd";
import { inspectShell, sqlClients, staticStdin, type ShellInvocation } from "../shared/shell-ast";
import { type ApprovedRunbookEntry } from "./runbook-state";

export const SQL_WRITE_RE =
  /\b(insert|update|delete|merge|replace|alter|drop|create|truncate|grant|revoke|copy|call|do|reindex|vacuum|refresh|comment|lock|set|begin|commit|setval|nextval|pg_terminate_backend|pg_cancel_backend|optimize|attach|detach|rename|kill)\b/i;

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
    if (/:8123\b|[?&]query=/i.test(arg)) return true;
    if (bin === "curl" && /^(?:-[fsSsvkLqI]*[dFT]|--(?:data|form|upload-file|json)\b)/.test(arg)) return true;
    if (bin === "wget" && /^--(?:post|body)-(?:data|file)\b/.test(arg)) return true;
    const methodFlag = /^(?:-[fsSsvkLqI]*X|--request=?|--method=?)(.*)$/.exec(arg);
    const method = methodFlag && (methodFlag[1] || args[i + 1]);
    if (method && !/^(GET|HEAD|OPTIONS)$/i.test(method)) return true;
    if (/^https?$/.test(bin) && /^(POST|PUT|PATCH|DELETE)$/i.test(arg)) return true;
  }
  return false;
}

// Only disregard an inherited host when the client has a literal host operand.
function hasExplicitHost(bin: string | undefined, args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    let arg = bin === "psql" ? psqlOption(args[i]) : args[i];
    const host = /^(?:-h(.*)|--host(?:=(.*))?)$/.exec(arg);
    if (host) {
      const value = arg === "-h" || arg === "--host" ? args[i + 1] : host[1] ?? host[2];
      return !!value && normalizeDbHosts(value).every(h => /^[\w.:[\]-]+$/.test(h) && !h.startsWith("-"));
    }
    const valueFlag = bin === "psql" ? /^-[cfvUpPL]/ : bin === "mysql" ? /^-[uePD]/ : /^-[qd]/;
    if (valueFlag.test(arg)) { if (arg.length === 2) i++; continue; }
    if (/^--(?:command|execute|file|username|user|port|set|query|database)$/.test(arg)) { i++; continue; }
    if (bin === "psql" && (arg === "-d" || arg === "--dbname")) arg = args[++i] ?? "";
    if (bin === "psql") arg = arg.replace(/^(?:--dbname=|-d)(?=postgres)/i, "");
    if (/^postgres(?:ql)?:\/\//i.test(arg) && bin === "psql") {
      try {
        const uri = new URL(arg);
        return !!uri.hostname && !["host", "service", "hostaddr"].some(key => uri.searchParams.has(key));
      } catch { return false; }
    }
    if (bin === "psql" && /^(--no-psqlrc|--no-password|--quiet|--single-transaction)$/.test(arg)) continue;
    if (arg.startsWith("-") && arg !== "-" && !/^--[\w-]+=/.test(arg)) return false;
  }
  return false;
}

function clientConnectionSettings(bin: string, settings: string[]): string[] {
  const prefix = bin === "psql" ? /^(?:PGHOST|PGHOSTADDR|PGSERVICE|PGSERVICEFILE)=/ :
    bin === "mysql" ? /^MYSQL_HOST=/ : bin === "clickhouse-client" ? /^CLICKHOUSE_HOST=/ : null;
  return prefix ? settings.filter(setting => prefix.test(setting)) : [];
}

function productionHost(call: ShellInvocation, prodHosts: string[], settings: string[], fileInput: boolean) {
  const {prefix: {bin, args}, words} = call;
  const explicit = hasExplicitHost(bin, args) && !words.some(word => word.hasExpansion) &&
    !args.some(a => /^(?:--defaults|--login-path)/.test(a));
  // File-backed migrations keep the historical fuse for conflicting or malformed literal selectors.
  const hostText = (fileInput && !explicit ? words.map(word => word.value) : args).join(" ");
  const literal = hostText.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).toLowerCase();
  const hosts = settings
    .filter(setting => !explicit || setting.startsWith("PGHOSTADDR="))
    .flatMap(setting => normalizeDbHosts(setting.slice(setting.indexOf("=") + 1)));
  return prodHosts.find(h => literal.includes(h) || hosts.includes(h));
}

function literalCurlRead(argv: string[]) {
  let body: string | undefined, urls = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-binary" || arg.startsWith("--data-binary=")) {
      if (body !== undefined) return false;
      body = arg === "--data-binary" ? argv[++i] : arg.slice(14);
    } else if (arg === "-H" || arg === "--header") {
      if (!/^Content-Type:\s*[\w.+/-]+(?:\s*;\s*charset=[\w-]+)?$/i.test(argv[++i] ?? "")) return false;
    } else if (arg === "-X" || arg === "--request") {
      if (argv[++i]?.toUpperCase() !== "POST") return false;
    } else if (/^https?:\/\//i.test(arg) && !/[?&]query=/i.test(arg)) urls++;
    else if (!/^-[fsSkL]+$/.test(arg)) return false;
  }
  return urls === 1 && !!body && /^\s*(select|show|describe|explain)\b[^;]*;?\s*$/i.test(body) &&
    !SQL_WRITE_RE.test(body) && !/[$\x60]/.test(body);
}

function readOnlySql(text: string): boolean {
  const withoutComments = text.replace(/^[ \t]*--[^\n]*$/gm, "").trim();
  return !SQL_WRITE_RE.test(withoutComments) && !/\\|\bselect\b[^;]*\binto\b/i.test(withoutComments) &&
    withoutComments.split(";").every(query => !query.trim() || /^\s*(select|show|describe|explain|values|with)\b/i.test(query));
}

function literalHttpRead(bin: string, args: string[]): boolean {
  if (args.some(arg => /^--data-binary(?:=|$)/.test(arg))) return bin === "curl" && literalCurlRead(args);
  if (bin !== "curl") return false;
  const payloads: string[] = [];
  let urls = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^https?:\/\//i.test(arg)) {
      urls++;
      try { payloads.push(...new URL(arg).searchParams.getAll("query")); } catch { return false; }
    } else if (/^(?:-d|--data(?:-raw)?)$/.test(arg)) payloads.push(args[++i] ?? "");
    else if (arg === "-X" || arg === "--request") {
      if (!/^(GET|POST)$/i.test(args[++i] ?? "")) return false;
    } else if (!/^-[fsSkL]+$/.test(arg)) return false;
  }
  return urls === 1 && payloads.length === 1 && !!payloads[0].trim() && readOnlySql(payloads[0]);
}

export function mayWriteSqlite(call: ShellInvocation, sql: string): boolean {
  const stdin = staticStdin(call);
  return (stdin !== undefined && (stdin === null || !readOnlySql(stdin))) ||
    call.words.some(word => word.hasExpansion) || SQL_WRITE_RE.test(sql) ||
    /(?:\bpragma\b|^\s*\.(?:read|restore|import))/im.test(sql);
}

export function checkProdDb(cmd: string | ShellInvocation[], prodHosts: string[], toolWorkdir = process.cwd(),
  approvedRunbooks: ApprovedRunbookEntry[] | (() => ApprovedRunbookEntry[]) = [], workbenchRoot = toolWorkdir): string | null {
  if (!prodHosts.length) return null;
  const hosts = prodHosts.map(h => h.toLowerCase());
  const commands = typeof cmd === "string" ? inspectShell(cmd, toolWorkdir) : cmd;
  let approved: ApprovedRunbookEntry[] | undefined;
  for (const call of commands) {
    const {prefix: {bin, args, dirs}, words, raw, redirs, stdin} = call;
    if (!bin || !sqlClients.has(bin) && !httpClients.has(bin)) continue;
    const isHttp = httpClients.has(bin);
    const settings = clientConnectionSettings(bin, call.inheritedDbSettings);
    const argText = args.join(" ");
    const fileInput = !isHttp && (args.some(arg => /^(?:--(?:file|queries-file)(?:=|$)|-[Xq1]*f)/.test(arg)) ||
      bin === "psql" && args.some(arg => /^-[^-cdfhLopPUv]*f/.test(arg)) ||
      /\\i\b|\.read\s|\bsource\s/i.test(argText) ||
      redirs.some(r => r.op === Redir.RdrIn || r.op === Redir.RdrInOut || r.op === Redir.DplIn));
    const host = productionHost(call, hosts, settings, fileInput);
    const dynamic = words.slice(words.length - args.length).some(word => word.hasExpansion) ||
      settings.some(setting => /[$`]/.test(setting));
    if (call.prefix.ambiguous) return "物理保险丝：无法确定 prod 数据库写入目标与输入。";
    if (!host) {
      const unknownConnection = !isHttp && (
        args.some(arg => /^(?:--(?:defaults|login-path)|service=)/.test(arg)) ||
        settings.some(setting => /^(?:PGSERVICE(?:FILE)?=)|[$`]/.test(setting))
      );
      if (unknownConnection || dynamic && (!isHttp || httpWrite(call)))
        return "物理保险丝：无法确定 prod 数据库写入目标与输入。";
      continue;
    }
    if (isHttp) {
      if (dynamic || httpWrite(call) && !literalHttpRead(bin, args))
        return "物理保险丝：检测到向 prod 数据库 (" + host + ") 发送写请求。";
      continue;
    }
    const input = staticStdin(call);
    const queryText = argText + "\n" + (typeof input === "string" ? input : "");
    if (/\bselect\b[^;]*\binto\b/i.test(queryText))
      return "物理保险丝：连接 prod 数据库 (" + host + ") 且包含写操作关键字 SELECT INTO";
    const write = queryText.match(SQL_WRITE_RE);
    if (fileInput || input === null) {
      approved ??= typeof approvedRunbooks === "function" ? approvedRunbooks() : approvedRunbooks;
      if (!stdin.pipeline && !stdin.indirect && !stdin.redirect?.heredoc && stdin.redirect?.op !== Redir.WordHdoc &&
          !settings.some(setting => /^(?:PGHOSTADDR|PGSERVICE|PGSERVICEFILE)=.+/.test(setting)) &&
          call.cwds.every(cwd => cwd && approved!.some(r =>
            migrationMatches(raw, workbenchRoot, resolveGitDirFlags(cwd, dirs) ?? cwd, r, hosts)))) continue;
      return "物理保险丝：连接 prod 数据库 (" + host + ") 且 SQL 来自文件或标准输入，请先批准对应 Runbook。";
    }
    if (write) return "物理保险丝：连接 prod 数据库 (" + host + ") 且包含写操作关键字 " + write[1].toUpperCase();
    if (dynamic || typeof input === "string" && !readOnlySql(input))
      return "物理保险丝：无法确定 prod 数据库写入目标与输入。";
  }
  return null;
}
