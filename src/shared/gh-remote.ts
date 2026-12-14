import { parseYamlFile } from "../workbench/config";
import { runGit } from "../git/git";
import { join, resolve } from "node:path";
import { unwrapShellPrefix } from "./shell";

/**
 * Parse a real Git remote URL (`git@host:owner/repo.git`, `https://host/owner/repo`, `ssh://...`).
 * NEVER accepts local filesystem paths like `/acme/svc` or `../acme/svc`.
 */
export function parseGitRemoteRepo(raw: string): { host: string; owner: string; repo: string } | null {
  const cleaned = raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (!cleaned) return null;
  // ssh scp-style: git@github.com:owner/repo
  const scp = cleaned.match(/^[^@/\s]+@([^:\s]+):([^/\s]+)\/([^/\s]+)$/);
  if (scp) {
    return {
      host: scp[1].toLowerCase(),
      owner: scp[2].toLowerCase(),
      repo: scp[3].toLowerCase(),
    };
  }
  // URL style: https://github.com/owner/repo or ssh://git@ghe.local/owner/repo
  const url = cleaned.match(/^(https?|ssh):\/\/(?:[^@/\s]+@)?([^:/\s]+)(?::(\d+))?\/([^/\s]+)\/([^/\s]+)$/i);
  if (url) {
    const [, scheme, hostname, port, owner, repo] = url;
    const defaultPort = scheme.toLowerCase() === "ssh" ? 22 : scheme.toLowerCase() === "https" ? 443 : 80;
    const host = hostname.toLowerCase() + (port && Number(port) !== defaultPort ? `:${Number(port)}` : "");
    return { host, owner: owner.toLowerCase(), repo: repo.toLowerCase() };
  }
  return null;
}

/**
 * Parse a `gh -R` / PR-URL repository spec (`[host/]owner/repo` or full remote URL).
 * Rejects absolute/relative filesystem paths (`/acme/svc`, `./acme/svc`, `../acme/svc`).
 */
export function parseGhRepoSpec(raw: string): { host: string; owner: string; repo: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith(".")) return null;
  const asRemote = parseGitRemoteRepo(trimmed);
  if (asRemote) return asRemote;

  const cleaned = trimmed.replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = cleaned.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  if (parts.length === 2) {
    return {
      host: "github.com",
      owner: parts[0].toLowerCase(),
      repo: parts[1].toLowerCase(),
    };
  }
  if (parts.length === 3 && /^[A-Za-z0-9][A-Za-z0-9._-]*(?::\d+)?$/.test(parts[0])) {
    return {
      host: parts[0].toLowerCase(),
      owner: parts[1].toLowerCase(),
      repo: parts[2].toLowerCase(),
    };
  }
  return null;
}

// pflag accepts joined short flags and optional "=value" for booleans.
const createValues = new Set([
  "repo",
  "head",
  "base",
  "assignee",
  "attach",
  "body",
  "body-file",
  "label",
  "milestone",
  "project",
  "recover",
  "reviewer",
  "template",
  "title",
]);
const createBooleans = new Set([
  "draft",
  "dry-run",
  "editor",
  "fill",
  "fill-first",
  "fill-verbose",
  "no-maintainer-edit",
  "web",
  "help",
]);
const editValues = new Set([
  "repo",
  "base",
  "attach",
  "body",
  "body-file",
  "milestone",
  "title",
  "add-assignee",
  "remove-assignee",
  "add-label",
  "remove-label",
  "add-project",
  "remove-project",
  "add-reviewer",
  "remove-reviewer",
]);
const editBooleans = new Set(["help", "remove-milestone"]);
const aliases: Record<string, string> = {
  R: "repo",
  H: "head",
  B: "base",
  a: "assignee",
  b: "body",
  F: "body-file",
  l: "label",
  m: "milestone",
  p: "project",
  r: "reviewer",
  t: "title",
  T: "template",
  d: "draft",
  e: "editor",
  f: "fill",
  w: "web",
};

// Go's CSV StringSlice reads one record, skips blank lines, and drops a final CR.
function isValidPflagCsvSlice(raw: string): boolean {
  if (!raw) return true;
  const text = raw.replace(/\r$/, "").replace(/^(?:\r?\n)+/, "");
  if (!text) return false;
  const field = /(?:"(?:[^"]|"")*"|[^",\n]*)(,|\r?\n|$)/y;
  for (;;) {
    const match = field.exec(text);
    if (!match) return false;
    if (match[1] !== ",") return true;
  }
}

export interface ParsedGhPrEditArgs {
  parseError: boolean;
  help: boolean;
  repo: string | null;
  title: string | null;
  body: string | null;
  bodyFile: string | null;
}

export interface ParsedGhPrCreateArgs extends ParsedGhPrEditArgs {
  dryRun: boolean;
  web: boolean;
  hasAttach: boolean;
  head: string | null;
  draft: boolean;
  fill: boolean;
  fillFirst: boolean;
  fillVerbose: boolean;
}

/** Parse create/new flags for callers that only have literal argument strings. */
export function parseGhPrCreateArgs(args: string[]): ParsedGhPrCreateArgs {
  return parseGhPrArgs(args, false);
}

/** Parse edit flags, consuming at most one PR selector without treating it as a flag value. */
export function parseGhPrEditArgs(args: string[]): ParsedGhPrEditArgs {
  const { parseError, help, repo, title, body, bodyFile } = parseGhPrArgs(args, true);
  return { parseError, help, repo, title, body, bodyFile };
}

type TrackedPrFlag = "repo" | "title" | "body" | "bodyFile" | "dryRun" | "help";

export type GhPrParseIssue =
  | { kind: "missing-value" | "invalid-list" | "invalid-boolean"; flag: string }
  | { kind: "unknown-option" | "extra-operand" };

/** Track effective argv slots and optionally report parse issues without exposing argument values. */
export function parseGhPrArgs(
  args: string[],
  edit: boolean,
  positions?: Partial<Record<TrackedPrFlag, number>>,
  issues?: GhPrParseIssue[],
  target?: { base?: string; selector?: string },
): ParsedGhPrCreateArgs {
  const valueFlags = edit ? editValues : createValues;
  const boolFlags = edit ? editBooleans : createBooleans;
  const out: ParsedGhPrCreateArgs = {
    parseError: false,
    help: false,
    dryRun: false,
    web: false,
    hasAttach: false,
    repo: null,
    head: null,
    title: null,
    body: null,
    bodyFile: null,
    draft: false,
    fill: false,
    fillFirst: false,
    fillVerbose: false,
  };
  let shortHelp = false;
  let operands = 0;
  function report(issue: GhPrParseIssue) {
    out.parseError = true;
    issues?.push(issue);
  }
  function assign(name: string, index: number, value?: string) {
    if (positions && name === "dry-run") positions.dryRun = index;
    if (positions && name === "help" && !shortHelp) positions.help = index;
    if (valueFlags.has(name)) {
      const key = name === "body-file" ? "bodyFile" : name;
      if (key === "repo" || key === "title" || key === "body" || key === "bodyFile") {
        if (positions) positions[key] = index;
        if (value !== undefined) out[key] = value;
      }
      if (value === undefined) report({ kind: "missing-value", flag: name });
      else if (
        /^(?:(?:add|remove)-)?(?:assignee|label|project|reviewer)$/.test(name) &&
        !isValidPflagCsvSlice(value)
      )
        report({ kind: "invalid-list", flag: name });
      else if (name === "head") out.head = value;
      else if (name === "attach") out.hasAttach = true;
      else if (name === "base" && target) target.base = value;
      return;
    }
    if (!boolFlags.has(name)) {
      report({ kind: "unknown-option" });
      return;
    }
    if (value !== undefined && !/^(?:1|0|[tTfF]|true|True|TRUE|false|False|FALSE)$/.test(value)) {
      report({ kind: "invalid-boolean", flag: name });
      return;
    }
    const enabled = value === undefined || /^(?:1|[tT]|true|True|TRUE)$/.test(value);
    if (name === "help" && !shortHelp) {
      out.help = enabled;
    }
    if (name === "web") out.web = enabled;
    if (name === "dry-run") {
      out.dryRun = enabled;
    }
    if (name === "draft" || name === "fill") out[name] = enabled;
    if (name === "fill-first") out.fillFirst = enabled;
    if (name === "fill-verbose") out.fillVerbose = enabled;
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      if (operands + args.length - i - 1 > Number(edit)) report({ kind: "extra-operand" });
      if (edit && target && !operands && args[i + 1]) target.selector = args[i + 1];
      break;
    }
    if (arg.startsWith("--")) {
      const [, name, attached] = /^--([^=]*)(?:=([\s\S]*))?$/.exec(arg)!;
      if (attached === undefined && valueFlags.has(name) && i + 1 < args.length) {
        i++;
        assign(name, i, args[i]);
      } else assign(name, i, attached);
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const key = arg[j];
        if (key === "h") {
          shortHelp = out.help = true;
          if (positions) positions.help = i;
          if (arg[j + 1] === "=") break;
          continue;
        }
        const name = aliases[key];
        if (!name) {
          report({ kind: "unknown-option" });
          break;
        }
        if (valueFlags.has(name)) {
          if (j + 1 < arg.length) assign(name, i, arg.slice(j + 1).replace(/^=/, ""));
          else if (i + 1 < args.length) {
            i++;
            assign(name, i, args[i]);
          } else assign(name, i);
          break;
        }
        if (arg[j + 1] === "=") {
          assign(name, i, arg.slice(j + 2));
          break;
        }
        assign(name, i);
      }
    } else if (++operands > Number(edit)) report({ kind: "extra-operand" });
    else if (edit && target) target.selector = arg;
  }
  return out;
}

export function repoOrigin(dir: string) {
  const result = runGit(dir, ["remote", "get-url", "origin"], 3000);
  return result.code === 0 ? parseGitRemoteRepo(result.stdout) : null;
}

export function resolveGhDefaultHost(effective: (key: string) => string, cwd = process.cwd()): string {
  const host = effective("GH_HOST");
  if (host) return host.toLowerCase();
  const home = effective("HOME");
  const configHome = effective("XDG_CONFIG_HOME") || (home && join(home, ".config"));
  const configDir = effective("GH_CONFIG_DIR") || (configHome && join(configHome, "gh"));
  if (configDir) {
    const config = parseYamlFile<Record<string, unknown>>(resolve(cwd, configDir, "hosts.yml"));
    const hosts = Object.keys(config ?? {}).map((key) => key.toLowerCase());
    if (hosts.length === 1) return hosts[0];
  }
  return "github.com";
}

const HOSTLESS_GH_REPO = /^[^/@:]+\/[^/]+$/;

export function qualifyGhRepoSpec(spec: string, effective: (key: string) => string, cwd: string): string {
  return HOSTLESS_GH_REPO.test(spec) ? `${resolveGhDefaultHost(effective, cwd)}/${spec}` : spec;
}

/** Extract the PR action and retain input token indices when the caller needs shell metadata. */
export function extractGhPrSubcommand(
  toks: string[],
  prefix = unwrapShellPrefix(toks),
  positions?: number[],
) {
  const index = toks.findIndex((tok) => tok === "gh" || tok.endsWith("/gh"));
  if (index < 0) return null;
  const args = prefix.bin === "gh" ? prefix.args : toks.slice(index + 1);
  const offset = toks.length - args.length;
  const flags: string[] = [];
  let sawPr = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("-")) {
      flags.push(arg);
      positions?.push(offset + i);
      if (arg === "-R" || arg === "--repo") {
        flags.push(args[++i] ?? "");
        positions?.push(offset + i);
      }
      continue;
    }
    if (sawPr) {
      if (positions) for (let j = i + 1; j < args.length; j++) positions.push(offset + j);
      return { subcmd: arg, subArgs: [...flags, ...args.slice(i + 1)], prefix };
    }
    if (arg !== "pr") return null;
    sawPr = true;
  }
  return null;
}
