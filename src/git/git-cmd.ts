import { checkoutEnvironment, isOid, runGit, runProcess } from "./git";
import { realpathSync } from "../shared/read-observer";
import { isAbsolute, resolve } from "node:path";
import { canonicalizeOsPath } from "../shared/path";

/**
 * Resolve git `-C <dir>` flags sequentially matching Git's `chdir()` semantics:
 * each non-empty operand is resolved physically via `realpathSync.native` against the preceding physical directory
 * (preserving `..` across symlinks). When `strict` is true, returns `null` if any `-C` directory cannot be resolved.
 */
export function resolveGitDirFlags(baseCwd: string | null, flags: string[], strict = false): string | null {
  const start = baseCwd ? 0 : flags.findLastIndex(isAbsolute);
  if (start < 0) return null;
  let dir = baseCwd ? (canonicalizeOsPath(baseCwd, ".") ?? baseCwd) : "/";
  for (const flag of flags.slice(start)) {
    if (!flag) continue;
    const physical = canonicalizeOsPath(dir, flag);
    if (!physical && strict) return null;
    dir = physical ?? resolve(dir, flag);
  }
  return dir;
}

/** Identify the Git subcommand and the argv position of a global help option, if present. */
export function extractGitSubcommand(tokens: string[]) {
  const gitIdx = tokens.findIndex((token) => token === "git" || token.endsWith("/git"));
  if (gitIdx < 0) return null;
  const gitDirFlags: string[] = [],
    configs: string[] = [];
  let hasUnsafeGlobalOverride = false;
  let globalHelpIndex: number | undefined;
  let beforeTerminator = true;
  for (let i = gitIdx + 1; i < tokens.length; i++) {
    const arg = tokens[i];
    if (!arg.startsWith("-"))
      return {
        gitIdx,
        gitDirFlags,
        configs,
        hasUnsafeGlobalOverride,
        ...(globalHelpIndex !== undefined && { globalHelpIndex }),
        subcmd: arg,
        subArgs: tokens.slice(i + 1),
      };
    if (/^-[Cc]/.test(arg)) {
      const values = arg[1] === "C" ? gitDirFlags : configs;
      if (arg.length > 2 || i + 1 < tokens.length) values.push(arg.slice(2) || tokens[++i]);
    } else if (/^--(?:git-dir|work-tree|namespace|config-env)(?:=|$)/.test(arg)) {
      hasUnsafeGlobalOverride = true;
      if (!arg.includes("=")) i++;
    } else if (arg === "--bare") hasUnsafeGlobalOverride = true;
    else if (arg === "--") beforeTerminator = false;
    else if (beforeTerminator && (arg === "--help" || arg === "-h")) globalHelpIndex ??= i;
  }
  return null;
}

// Shortest accepted spellings for the push options that affect guard decisions.
const PUSH_OPTIONS = [
  ["--mi", "--mirror"],
  ["--al", "--all"],
  ["--br", "--branches"],
  ["--ta", "--tags"],
  ["--fo", "--force"],
  ["--force-w", "--force-with-lease"],
  ["--force-i", "--force-if-includes"],
  ["--de", "--delete"],
  ["--no-de", "--no-delete"],
  ["--pr", "--prune"],
  ["--rep", "--repo"],
  ["--fol", "--follow-tags"],
  ["--no-fol", "--no-follow-tags"],
  ["--pu", "--push-option"],
  ["--rec", "--receive-pack"],
  ["--ex", "--exec"],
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

function gitDirectory(dir: string, args: string[]) {
  const result = runGit(dir, ["rev-parse", ...args], 3000);
  const path = result.stdout.replace(/\n$/, "");
  if (result.code || !path) return null;
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

export const getCanonicalGitCommonDir = (dir: string) =>
  gitDirectory(dir, ["--path-format=absolute", "--git-common-dir"]);
export const getGitTopLevel = (dir: string) => gitDirectory(dir, ["--show-toplevel"]);

const harmlessPushOptions =
  /^--(?:no-)?(?:verbose|quiet|porcelain|thin|set-upstream|progress|verify|signed|atomic|ipv4|ipv6)$/;

export function gitPushTargets(args: string[]) {
  const operands: string[] = [];
  let afterOptions = false,
    wide = false,
    deleting = false,
    dryRun = false;
  let followTags: boolean | undefined;
  let recurse: string | undefined;
  let repositoryOption: string | undefined;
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
      else if (option === "--follow-tags" || option === "--no-follow-tags")
        followTags = option === "--follow-tags";
      else if (option === "--recurse-submodules")
        recurse = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      else if (option === "--no-recurse-submodules") recurse = "no";
      else if (option === "--repo") {
        // A positional repository overrides this setting. Without it there
        // is no positional refspec, even when --repo picks the remote.
        repositoryOption = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      } else if (["--all", "--branches", "--mirror", "--tags", "--prune"].includes(option)) {
        wide = true;
      } else if (
        !harmlessPushOptions.test(option) &&
        !/^--no-(?:force(?:-with-lease|-if-includes)?|tags|all|branches|mirror|prune)$/.test(option)
      )
        return null;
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
      if (
        extra !== undefined ||
        (deleting && destination !== undefined) ||
        /[*\x00-\x20]/.test(spec) ||
        !(destination ?? source)
      )
        return null;
      refs.push({
        source: deleting ? "" : source,
        destination: destination ?? source,
        implicit: !deleting && destination === undefined,
      });
    }
  }
  return { remote, refs, wide, dryRun, followTags, recurse, repositoryOption };
}

function localGit(dir: string, args: string[]) {
  const env = {
    ...checkoutEnvironment(),
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  return runProcess(["git", "-C", dir, ...args], { env, timeoutMs: 1000 });
}

export function resolveLocalCommit(dir: string, source: string) {
  const rev = localGit(dir, ["rev-parse", "--verify", "--end-of-options", source + "^{commit}"]);
  const commit = rev.stdout.trim();
  return !rev.code && isOid(commit) ? commit : "";
}

export function unambiguousLocalTag(dir: string, tag: string) {
  return (
    !localGit(dir, ["show-ref", "--verify", "--quiet", "refs/tags/" + tag]).code &&
    localGit(dir, ["show-ref", "--verify", "--quiet", "refs/heads/" + tag]).code === 1
  );
}

const gitBoolEnabled = (value?: string) =>
  value !== undefined && !/^(?:|false|no|off|[+-]?0+)$/i.test(value.trim());

export function resolveGitPushTargets(dir: string, push: NonNullable<ReturnType<typeof gitPushTargets>>) {
  const result = localGit(dir, [
    "config",
    "--null",
    "--get-regexp",
    "^(push\\.(followtags|default|recursesubmodules)|submodule\\.recurse|remote\\..*\\.push|remotes\\..*)$",
  ]);
  if (result.code > 1) return null;
  const config = new Map<string, string>();
  for (const entry of result.stdout.split("\0").filter(Boolean)) {
    const newline = entry.indexOf("\n");
    config.set(
      newline < 0 ? entry : entry.slice(0, newline),
      newline < 0 ? "true" : entry.slice(newline + 1),
    );
  }
  if (config.has("remotes." + push.remote)) return null;
  const recurse = push.recurse ?? config.get("push.recursesubmodules");
  if (recurse ? !["no", "check"].includes(recurse) : gitBoolEnabled(config.get("submodule.recurse")))
    return null;
  const refs = [];
  for (const ref of push.refs) {
    if (
      ref.implicit &&
      (config.has("remote." + push.remote + ".push") || config.get("push.default") === "upstream")
    )
      return null;
    if (ref.implicit && ref.destination === "HEAD") {
      const head = localGit(dir, ["symbolic-ref", "--quiet", "HEAD"]);
      if (head.code) return null;
      refs.push({ ...ref, destination: head.stdout.trim() });
    } else refs.push(ref);
  }
  return { refs, followTags: push.followTags ?? gitBoolEnabled(config.get("push.followtags")) };
}

/** Materialize a no-refspec push only when Git configuration selects one ordinary branch. */
export function resolveImplicitBranchPush(dir: string, push: NonNullable<ReturnType<typeof gitPushTargets>>) {
  const result = localGit(dir, ["symbolic-ref", "--quiet", "HEAD"]);
  const head = result.stdout.trimEnd();
  if (result.code || !head.startsWith("refs/heads/")) return null;
  const branch = head.slice(11);
  const config = (key: string) => {
    const value = localGit(dir, ["config", "--get", key]);
    return value.code === 0 ? value.stdout.replace(/\n$/, "") : undefined;
  };
  const upstream = config("branch." + branch + ".remote");
  const remote =
    push.remote ??
    push.repositoryOption ??
    config("branch." + branch + ".pushRemote") ??
    config("remote.pushDefault") ??
    upstream ??
    "origin";
  if (
    !remote ||
    remote === "." ||
    remote.startsWith("-") ||
    localGit(dir, ["remote", "get-url", remote]).code
  )
    return null;
  const configured = localGit(dir, ["config", "--get-all", "remote." + remote + ".push"]);
  if (configured.code !== 1) {
    if (configured.code !== 0) return null;
    const specs = configured.stdout.trimEnd().split("\n");
    if (specs.length !== 1 || !/^refs\/heads\/[^:]+:refs\/heads\/[^:]+$/.test(specs[0])) return null;
    const explicit = gitPushTargets([remote, specs[0]]);
    return explicit ? { ...push, remote, refs: explicit.refs } : null;
  }
  const destination = config("branch." + branch + ".merge");
  const mode = config("push.default") ?? "simple";
  if (mode === "current" || (mode === "simple" && upstream && remote !== upstream))
    return { ...push, remote, refs: [{ source: head, destination: head, implicit: false }] };
  if (
    remote === upstream &&
    destination?.startsWith("refs/heads/") &&
    !destination.includes("\n") &&
    (mode === "upstream" || mode === "tracking" || (mode === "simple" && destination === head))
  )
    return { ...push, remote, refs: [{ source: head, destination, implicit: false }] };
  return null;
}
