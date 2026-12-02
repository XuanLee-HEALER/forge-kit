import { isAbsolute } from "node:path";
import { checkoutEnvironment, isOid, locateRepo, runProcess } from "../git";
import { canonicalJson, sha256String } from "../ledger/types";
import { canonicalRepoPath, type WorkbenchConfig } from "../config";
import { extractGitSubcommand, gitPushTargets, requestsForcedPush, resolveGitDirFlags } from "../shared/git-cmd";
import { inspectShell, type ShellInvocation } from "../shared/shell-ast";
import { hasApprovedTag } from "./runbook-state";

export function checkGitPhysicalFuse(cmd: string | ShellInvocation[], cfg: WorkbenchConfig): string | null {
  const commands = typeof cmd === "string" ? inspectShell(cmd, process.cwd()) : cmd;
  for (const {prefix, words} of commands) {
    if (prefix.bin !== "git") continue;
    const git = extractGitSubcommand(["git", ...prefix.args]);
    if (!git) continue;
    if (words.some(word => word.value === git.subcmd && word.hasExpansion))
      return "物理保险丝：无法确定 Git 子命令。";
    // Shared worktree destructive operations
    if (cfg.guard.block_shared_worktree_ops) {
      if (git.subcmd === "stash") {
        // Allow strictly read-only `git stash list` and `git stash show`
        const firstArg = git.subArgs.find((a) => !a.startsWith("-")) ?? "";
        if (firstArg !== "list" && firstArg !== "show") {
          return "物理保险丝（共享工作树）：禁止写入型 `git stash`，工作树可能存在用户未提交改动。";
        }
      }
      if (git.subcmd === "restore") {
        return "物理保险丝（共享工作树）：禁止 `git restore`，工作树可能存在用户未提交改动。";
      }
      if (git.subcmd === "reset") {
        return "物理保险丝（共享工作树）：禁止 `git reset`，工作树可能存在用户未提交改动。";
      }
      if (git.subcmd === "clean" && git.subArgs.some((a) => /^-[a-z]*f/.test(a) || a === "--force")) {
        return "物理保险丝（共享工作树）：禁止 `git clean -f`。";
      }
      if (git.subcmd === "checkout" && git.subArgs.includes("--")) {
        return "物理保险丝（共享工作树）：禁止 `git checkout -- <path>` 丢弃工作区改动。";
      }
      if (git.subcmd === "commit" && git.subArgs.includes("--amend")) {
        return "物理保险丝（共享工作树）：禁止 `git commit --amend`。";
      }
      if (
        git.subcmd === "add" &&
        git.subArgs.some(
          (a) => a === "-A" || a === "--all" || a === "." || a === "./" || a === "-u" || a === "--update",
        )
      ) {
        return "物理保险丝（共享工作树）：禁止 `git add -A / . / -u`，请逐文件 `git add <file>` 并带 pathspec 提交。";
      }
    }

    if (git.subcmd === "push" && requestsForcedPush(git.subArgs))
      return "物理保险丝：禁止强制推送或使用强制 refspec 覆盖远端历史。";
    if (["push", "checkout", "add", "commit", "stash", "clean"].includes(git.subcmd) &&
        words.some(word => word.hasExpansion && /[$`]/.test(word.value)))
      return "物理保险丝：无法确定 Git 写入参数。";
  }
  return null;
}

const unknownPush = "物理保险丝：无法确定 Git push 目标 ref，请明确指定普通分支。";
const protectedBranch = "物理保险丝：禁止直接推送受保护分支，请使用经批准的 forge ship。";
const productionTag = "物理保险丝：推送生产标签需要当前会话对该标签、仓库和提交的批准。";
const enablesPush = (value?: string) => value !== undefined && !/^(?:|false|no|off|[+-]?0+)$/i.test(value.trim());

function gitMetadata(dir: string, args: string[]) {
  const env = {...checkoutEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0"};
  return runProcess(["git", "-C", dir, ...args], {env, timeoutMs: 1000});
}

function protectedSettings(dir: string) {
  const config = gitMetadata(dir, ["config", "--null", "--get-regexp",
    "^(push\\.(followtags|default|recursesubmodules)|submodule\\.recurse|remote\\..*\\.push|remotes\\..*)$"]);
  if (config.code > 1) return;
  const entries = new Map<string, string>();
  for (const entry of config.stdout.split("\0").filter(Boolean)) {
    const lf = entry.indexOf("\n");
    entries.set(lf < 0 ? entry : entry.slice(0, lf), lf < 0 ? "true" : entry.slice(lf + 1));
  }
  return entries;
}

function approvedTag(root: string, cfg: WorkbenchConfig, dir: string, tag: string, source: string, session?: string | null) {
  if (!session?.trim() || !source) return false;
  const checkout = locateRepo(root, dir);
  if (!checkout || !cfg.repos.some(repo => canonicalRepoPath(root, repo) === checkout.repo)) return false;
  const rev = gitMetadata(dir, ["rev-parse", "--verify", "--end-of-options", source + "^{commit}"]);
  const commit = rev.stdout.trim();
  if (rev.code || !isOid(commit)) return false;
  const origins = [
    gitMetadata(dir, ["remote", "get-url", "--all", "origin"]),
    gitMetadata(dir, ["remote", "get-url", "--push", "--all", "origin"]),
  ];
  if (origins.some(result => result.code || !result.stdout.trim() || result.stdout.trim().includes("\n"))) return false;
  return hasApprovedTag(root, session, { repo: checkout.repo, tag, commit,
    originHash: sha256String(canonicalJson(origins.map(result => result.stdout.trim()))) });
}

export function checkGitPushTargets(
  root: string, commands: ShellInvocation[], cfg: WorkbenchConfig, session?: string | null,
): string | null {
  const branches = new Set(cfg.guard.protected_branches.map(ref => ref.replace(/^refs\/heads\//, "")));
  const tags = cfg.guard.prod_tag_patterns.map(pattern => new RegExp(pattern));
  if (!branches.size && !tags.length) return null;
  for (const {prefix, words, cwds} of commands) {
    if (prefix.bin !== "git") continue;
    const git = extractGitSubcommand(["git", ...prefix.args]);
    if (!git || git.subcmd !== "push") continue;
    const push = gitPushTargets(git.subArgs);
    if (push?.dryRun) continue;
    if (!push || push.wide || !push.remote || !push.refs.length) return unknownPush;
    const shellPrefix = words.slice(0, words.length - prefix.args.length - 1);
    if (git.hasUnsafeGlobalOverride || git.configs.length || words.some(word => word.hasExpansion) ||
        shellPrefix.some(word => /^(?:GIT_[A-Z0-9_]+|HOME|XDG_CONFIG_HOME)=/.test(word.value))) return unknownPush;
    const dirs = [...prefix.dirs, ...git.gitDirFlags];
    const base = cwds.length === 1 ? cwds[0] : null;
    const absolute = dirs.findLastIndex(isAbsolute);
    const dir = base ? resolveGitDirFlags(base, dirs, true) :
      absolute >= 0 ? resolveGitDirFlags("/", dirs.slice(absolute), true) : null;
    if (!dir) return unknownPush;
    const config = protectedSettings(dir);
    if (!config || config.has("remotes." + push.remote)) return unknownPush;
    const recurse = push.recurse ?? config.get("push.recursesubmodules");
    if (recurse ? !["no", "check"].includes(recurse) : enablesPush(config.get("submodule.recurse"))) return unknownPush;
    if (tags.length && (push.followTags ?? enablesPush(config.get("push.followtags")))) return productionTag;

    for (const { source, destination, implicit } of push.refs) {
      let ref = destination;
      if (implicit && ref === "HEAD") {
        const result = gitMetadata(dir, ["symbolic-ref", "--quiet", "HEAD"]);
        if (result.code) return unknownPush;
        ref = result.stdout.trim();
      }
      if (implicit && (config.has("remote." + push.remote + ".push") || config.get("push.default") === "upstream"))
        return unknownPush;
      const branch = ref.startsWith("refs/heads/") ? ref.slice(11) : ref.startsWith("refs/") ? "" : ref.replace(/^heads\//, "");
      if (branches.has(branch)) return protectedBranch;
      // Unqualified targets can match a remote tag. Without a remote lookup,
      // only an explicit tag destination or a unique local tag can be bound.
      const tag = ref.startsWith("refs/tags/") ? ref.slice(10) : ref.startsWith("refs/") ? "" : ref.replace(/^tags\//, "");
      if (!tag || !tags.some(pattern => pattern.test(tag))) continue;
      const fullTag = "refs/tags/" + tag;
      const explicit = ref === fullTag;
      if (!explicit && (!implicit || gitMetadata(dir, ["show-ref", "--verify", "--quiet", fullTag]).code ||
          gitMetadata(dir, ["show-ref", "--verify", "--quiet", "refs/heads/" + tag]).code !== 1))
        return productionTag;
      if (push.remote !== "origin" || push.refs.length !== 1 ||
          !approvedTag(root, cfg, dir, tag, implicit ? fullTag : source, session)) return productionTag;
    }
  }
  return null;
}
