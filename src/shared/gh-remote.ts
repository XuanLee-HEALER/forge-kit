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
const valueFlags = new Set([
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
const boolFlags = new Set([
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

export interface ParsedGhPrCreateArgs {
  parseError: boolean;
  help: boolean;
  dryRun: boolean;
  web: boolean;
  hasAttach: boolean;
  repo: string | null;
  head: string | null;
}

export function parseGhPrCreateArgs(args: string[]): ParsedGhPrCreateArgs {
  const out: ParsedGhPrCreateArgs = {
    parseError: false,
    help: false,
    dryRun: false,
    web: false,
    hasAttach: false,
    repo: null,
    head: null,
  };
  let shortHelp = false;
  function assign(name: string, value?: string) {
    if (valueFlags.has(name)) {
      if (
        value === undefined ||
        (/^(?:assignee|label|project|reviewer)$/.test(name) && !isValidPflagCsvSlice(value))
      )
        out.parseError = true;
      else if (name === "repo" || name === "head") out[name] = value;
      else if (name === "attach") out.hasAttach = true;
      return;
    }
    if (
      !boolFlags.has(name) ||
      (value !== undefined && !/^(?:1|0|[tTfF]|true|True|TRUE|false|False|FALSE)$/.test(value))
    ) {
      out.parseError = true;
      return;
    }
    const enabled = value === undefined || /^(?:1|[tT]|true|True|TRUE)$/.test(value);
    if (name === "help") out.help = shortHelp || enabled;
    if (name === "web") out.web = enabled;
    if (name === "dry-run") out.dryRun = enabled;
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      if (i + 1 < args.length) out.parseError = true;
      break;
    }
    if (arg.startsWith("--")) {
      const [, name, attached] = /^--([^=]*)(?:=([\s\S]*))?$/.exec(arg)!;
      assign(name, attached ?? (valueFlags.has(name) ? args[++i] : undefined));
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const key = arg[j];
        if (key === "h") {
          shortHelp = out.help = true;
          if (arg[j + 1] === "=") break;
          continue;
        }
        const name = aliases[key];
        if (!name) {
          out.parseError = true;
          break;
        }
        if (valueFlags.has(name)) {
          assign(name, j + 1 < arg.length ? arg.slice(j + 1).replace(/^=/, "") : args[++i]);
          break;
        }
        if (arg[j + 1] === "=") {
          assign(name, arg.slice(j + 2));
          break;
        }
        assign(name);
      }
    } else out.parseError = true;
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

export function extractGhPrSubcommand(toks: string[], prefix = unwrapShellPrefix(toks)) {
  const index = toks.findIndex((tok) => tok === "gh" || tok.endsWith("/gh"));
  if (index < 0) return null;
  const args = prefix.bin === "gh" ? prefix.args : toks.slice(index + 1);
  const flags: string[] = [];
  let sawPr = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("-")) {
      flags.push(arg);
      if (arg === "-R" || arg === "--repo") flags.push(args[++i] ?? "");
      continue;
    }
    if (sawPr) return { subcmd: arg, subArgs: [...flags, ...args.slice(i + 1)], prefix };
    if (arg !== "pr") return null;
    sawPr = true;
  }
  return null;
}
