import { checkoutEnvironment, isOid, runGit, runProcess } from "../git";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { canonicalizeOsPath } from "./path";

/**
 * Resolve git `-C <dir>` flags sequentially matching Git's `chdir()` semantics:
 * each non-empty operand is resolved physically via `realpathSync.native` against the preceding physical directory
 * (preserving `..` across symlinks). When `strict` is true, returns `null` if any `-C` directory cannot be resolved.
 */
export function resolveGitDirFlags(
  baseCwd: string | null,
  flags: string[],
  strict = false,
): string | null {
  if (!baseCwd) {
    const absolute = flags.findLastIndex(isAbsolute);
    if (absolute < 0) return null;
    return resolveGitDirFlags("/", flags.slice(absolute), strict);
  }
  let dir = canonicalizeOsPath(baseCwd, ".") ?? baseCwd;
  for (const f of flags) {
    if (!f) continue; // Git treats empty `-C ""` as a no-op
    const phys = canonicalizeOsPath(dir, f);
    if (phys) {
      dir = phys;
    } else if (strict) {
      return null;
    } else {
      dir = resolve(dir, f);
    }
  }
  return dir;
}

export function extractGitSubcommand(
  tokens: string[],
): {
  gitIdx: number;
  gitDirFlags: string[];
  configs: string[];
  hasUnsafeGlobalOverride: boolean;
  subcmd: string;
  subArgs: string[];
} | null {
  const UNSAFE_GLOBAL_VALUE_FLAGS = new Set([
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
  ]);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t !== "git" && !t.endsWith("/git")) continue;
    const gitDirFlags: string[] = [];
    const configs: string[] = [];
    let hasUnsafeGlobalOverride = false;
    let j = i + 1;
    while (j < tokens.length) {
      const a = tokens[j];
      if (a === "-C" && j + 1 < tokens.length) {
        gitDirFlags.push(tokens[j + 1]);
        j += 2;
        continue;
      }
      if (a.startsWith("-C") && a.length > 2) {
        gitDirFlags.push(a.slice(2));
        j++;
        continue;
      }
      if (a === "-c" && j + 1 < tokens.length) {
        configs.push(tokens[j + 1]);
        j += 2;
        continue;
      }
      if (a.startsWith("-c") && a.length > 2) {
        configs.push(a.slice(2));
        j++;
        continue;
      }
      if (a === "--bare") {
        hasUnsafeGlobalOverride = true;
        j++;
        continue;
      }
      if (UNSAFE_GLOBAL_VALUE_FLAGS.has(a)) {
        hasUnsafeGlobalOverride = true;
        j += 2;
        continue;
      }
      if (
        a.startsWith("--git-dir=") ||
        a.startsWith("--work-tree=") ||
        a.startsWith("--namespace=") ||
        a.startsWith("--config-env=")
      ) {
        hasUnsafeGlobalOverride = true;
        j++;
        continue;
      }
      if (a.startsWith("-")) {
        j++;
        continue;
      }
      return {
        gitIdx: i,
        gitDirFlags,
        configs,
        hasUnsafeGlobalOverride,
        subcmd: a,
        subArgs: tokens.slice(j + 1),
      };
    }
  }
  return null;
}

// Shortest accepted spellings for the push options that affect guard decisions.
const PUSH_OPTIONS = [
  ["--mi", "--mirror"], ["--al", "--all"], ["--br", "--branches"], ["--ta", "--tags"],
  ["--fo", "--force"], ["--force-w", "--force-with-lease"], ["--force-i", "--force-if-includes"],
  ["--de", "--delete"], ["--no-de", "--no-delete"], ["--pr", "--prune"], ["--rep", "--repo"],
  ["--fol", "--follow-tags"], ["--no-fol", "--no-follow-tags"],
  ["--pu", "--push-option"], ["--rec", "--receive-pack"], ["--ex", "--exec"],
];

function canonicalPushOption(token: string): string {
  const name = token.split("=", 1)[0];
  const match = PUSH_OPTIONS.find(([min, full]) => name.startsWith(min) && full.startsWith(name));
  if (match) return match[1];
  // Git also accepts shorter unambiguous prefixes (for example --m for --mirror).
  const candidates = PUSH_OPTIONS.filter(([, full]) => full.startsWith(name));
  if (!name.startsWith("--no-") && candidates.length === 1) return candidates[0][1];
  if (name.startsWith("--force-") && candidates.length) return "--force";
  return name;
}

/** True for force options and refspecs that explicitly permit overwriting history. */
export function requestsForcedPush(args: string[]): boolean {
  let afterOptions = false;
  let hasDestination = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterOptions && arg === "--") {
      afterOptions = true;
      continue;
    }
    if (!afterOptions && arg.startsWith("--")) {
      const option = canonicalPushOption(arg);
      if (["--force", "--force-with-lease", "--force-if-includes", "--mirror"].includes(option)) return true;
      if (option === "--repo") hasDestination = true;
      if (["--repo", "--push-option", "--receive-pack", "--exec"].includes(option) && !arg.includes("=")) i++;
      continue;
    }
    if (!afterOptions && arg.startsWith("-")) {
      for (const [index, flag] of [...arg.slice(1)].entries()) {
        if (flag === "f") return true;
        if (flag === "o") {
          if (index === arg.length - 2) i++;
          break;
        }
      }
      continue;
    }
    if (hasDestination && arg.startsWith("+")) return true;
    hasDestination = true;
  }
  return false;
}

export function getCanonicalGitCommonDir(dir: string): string | null {
  const res = runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 3000);
  const path = res.stdout.replace(/\n$/, "");
  if (res.code !== 0 || !path) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

export function getGitTopLevel(dir: string): string | null {
  const top = runGit(dir, ["rev-parse", "--show-toplevel"], 3000);
  if (top.code !== 0) return null;
  try {
    return realpathSync.native(top.stdout.replace(/\n$/, ""));
  } catch {
    return null;
  }
}

const harmlessPushOptions = /^--(?:no-)?(?:verbose|quiet|porcelain|thin|set-upstream|progress|verify|signed|atomic|ipv4|ipv6)$/;

export function gitPushTargets(args: string[]) {
  const operands: string[] = [];
  let afterOptions = false, wide = false, deleting = false, dryRun = false;
  let followTags: boolean | undefined;
  let recurse: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (afterOptions || !arg.startsWith("-")) {
      operands.push(arg);
    } else if (arg === "--") {
      afterOptions = true;
    } else if (arg.startsWith("--")) {
      const option = canonicalPushOption(arg);
      if (option === "--delete" || option === "--no-delete") deleting = option === "--delete";
      else if (option === "--dry-run" || option === "--no-dry-run") dryRun = option === "--dry-run";
      else if (option === "--follow-tags" || option === "--no-follow-tags") followTags = option === "--follow-tags";
      else if (option === "--recurse-submodules") recurse = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      else if (option === "--no-recurse-submodules") recurse = "no";
      else if (option === "--repo") {
        // A positional repository overrides this setting. Without it there
        // is no positional refspec, even when --repo picks the remote.
        if (!arg.includes("=")) i++;
      } else if (["--all", "--branches", "--mirror", "--tags", "--prune"].includes(option)) {
        wide = true;
      } else if (!harmlessPushOptions.test(option) && !/^--no-(?:force(?:-with-lease|-if-includes)?|tags|all|branches|mirror|prune)$/.test(option)) return null;
    } else {
      for (const flag of arg.slice(1)) {
        if (flag === "d") deleting = true;
        else if (flag === "n") dryRun = true;
        else if (!"vqu46".includes(flag)) return null;
      }
    }
  }
  const [remote, ...specs] = operands;
  const refs: { source: string; destination: string; implicit: boolean }[] = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (spec === "tag") {
      if (!specs[i + 1] || /[*\x00-\x20:]/.test(specs[i + 1])) return null;
      const ref = "refs/tags/" + specs[++i];
      refs.push({ source: deleting ? "" : ref, destination: ref, implicit: false });
    } else {
      const [source, destination, extra] = spec.split(":");
      if (extra !== undefined || (deleting && destination !== undefined) ||
          /[*\x00-\x20]/.test(spec) || !(destination ?? source)) return null;
      refs.push({ source: deleting ? "" : source, destination: destination ?? source, implicit: !deleting && destination === undefined });
    }
  }
  return { remote, refs, wide, dryRun, followTags, recurse };
}

function localGit(dir: string, args: string[]) {
  const env = {...checkoutEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0"};
  return runProcess(["git", "-C", dir, ...args], {env, timeoutMs: 1000});
}

export function resolveLocalCommit(dir: string, source: string) {
  const rev = localGit(dir, ["rev-parse", "--verify", "--end-of-options", source + "^{commit}"]);
  const commit = rev.stdout.trim();
  return !rev.code && isOid(commit) ? commit : "";
}

export function unambiguousLocalTag(dir: string, tag: string) {
  return !localGit(dir, ["show-ref", "--verify", "--quiet", "refs/tags/" + tag]).code &&
    localGit(dir, ["show-ref", "--verify", "--quiet", "refs/heads/" + tag]).code === 1;
}

const gitBoolEnabled = (value?: string) => value !== undefined && !/^(?:|false|no|off|[+-]?0+)$/i.test(value.trim());

export function resolveGitPushTargets(dir: string, push: NonNullable<ReturnType<typeof gitPushTargets>>) {
  const result = localGit(dir, ["config", "--null", "--get-regexp",
    "^(push\\.(followtags|default|recursesubmodules)|submodule\\.recurse|remote\\..*\\.push|remotes\\..*)$"]);
  if (result.code > 1) return null;
  const config = new Map<string, string>();
  for (const entry of result.stdout.split("\0").filter(Boolean)) {
    const newline = entry.indexOf("\n");
    config.set(newline < 0 ? entry : entry.slice(0, newline), newline < 0 ? "true" : entry.slice(newline + 1));
  }
  if (config.has("remotes." + push.remote)) return null;
  const recurse = push.recurse ?? config.get("push.recursesubmodules");
  if (recurse ? !["no", "check"].includes(recurse) : gitBoolEnabled(config.get("submodule.recurse"))) return null;
  const refs = [];
  for (const ref of push.refs) {
    if (ref.implicit && (config.has("remote." + push.remote + ".push") || config.get("push.default") === "upstream"))
      return null;
    if (ref.implicit && ref.destination === "HEAD") {
      const head = localGit(dir, ["symbolic-ref", "--quiet", "HEAD"]);
      if (head.code) return null;
      refs.push({...ref, destination: head.stdout.trim()});
    } else refs.push(ref);
  }
  return { refs, followTags: push.followTags ?? gitBoolEnabled(config.get("push.followtags")) };
}
