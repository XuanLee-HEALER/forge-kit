import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { locateRepo } from "../git";
import { checkoutOriginHash } from "../ledger/git-pin";
import { canonicalRepoPath, type WorkbenchConfig } from "../config";
import {
  extractGitSubcommand, gitPushTargets, requestsForcedPush, resolveGitDirFlags,
  resolveGitPushTargets, resolveLocalCommit, unambiguousLocalTag,
} from "../shared/git-cmd";
import { inspectShell, originalShellCall, type ShellInvocation } from "../shared/shell-ast";
import { shellWord } from "../shared/shell-words";
import { loadApprovedRunbooksForSession } from "./runbook-state";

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
function standalonePush(invocation: ShellInvocation) {
  const call = originalShellCall(invocation);
  if (!call) return false;
  const {node, source} = call;
  const stmt = source.ast.stmts;
  if (stmt.length !== 1 || stmt[0] !== node || node.redirs.length || node.background || node.coprocess ||
      node.negated || node.cmd?.type !== "CallExpr" || node.cmd.assigns.length) return false;
  const program = shellWord(node.cmd.args[0], source).value;
  if (program === "git") return true;
  const git = isAbsolute(program) && Bun.which("git");
  return !!git && realpathSync(program) === realpathSync(git);
}

function approvedTag(root: string, cfg: WorkbenchConfig, dir: string, tag: string, source: string, session?: string | null) {
  const ref = source && resolveLocalCommit(dir, source);
  const checkout = session?.trim() && ref && locateRepo(root, dir);
  if (!checkout || !cfg.repos.some(repo => canonicalRepoPath(root, repo) === checkout.repo)) return false;
  const originHash = checkoutOriginHash(dir, 1000);
  return !!originHash && loadApprovedRunbooksForSession(root, session,
    { repo: checkout.repo, tag, commit: ref, originHash }).length > 0;
}

export function checkGitPushTargets(
  root: string, commands: ShellInvocation[], cfg: WorkbenchConfig, session?: string | null,
): string | null {
  const branches = new Set(cfg.guard.protected_branches.map(ref => ref.replace(/^refs\/heads\//, "")));
  const tags = cfg.guard.prod_tag_patterns.map(pattern => new RegExp(pattern));
  if (!branches.size && !tags.length) return null;
  for (const invocation of commands) {
    const {prefix, words, cwds} = invocation;
    if (prefix.bin !== "git") continue;
    const git = extractGitSubcommand(["git", ...prefix.args]);
    if (!git || git.subcmd !== "push") continue;
    const push = gitPushTargets(git.subArgs);
    if (push?.dryRun) continue;
    if (!push || push.wide || !push.remote || !push.refs.length) return unknownPush;
    const shellPrefix = words.slice(0, words.length - prefix.args.length - 1);
    if (git.hasUnsafeGlobalOverride || git.configs.length || words.some(word => word.hasExpansion) ||
        shellPrefix.some(word => /^(?:GIT_[A-Z0-9_]+|HOME|XDG_CONFIG_HOME)=/.test(word.value))) return unknownPush;
    const dir = resolveGitDirFlags(cwds.length === 1 ? cwds[0] : null, [...prefix.dirs, ...git.gitDirFlags], true);
    const targets = dir && resolveGitPushTargets(dir, push);
    if (!targets) return unknownPush;
    if (targets.followTags && tags.length) return productionTag;
    for (const { source, destination: ref, implicit } of targets.refs) {
      const branch = ref.startsWith("refs/heads/") ? ref.slice(11) : ref.startsWith("refs/") ? "" : ref.replace(/^heads\//, "");
      if (branches.has(branch)) return protectedBranch;
      // Unqualified targets can match a remote tag. Without a remote lookup,
      // only an explicit tag destination or a unique local tag can be bound.
      const tag = ref.startsWith("refs/tags/") ? ref.slice(10) : ref.startsWith("refs/") ? "" : ref.replace(/^tags\//, "");
      if (!tag || !tags.some(pattern => pattern.test(tag))) continue;
      // The local pin is a snapshot for one command. A compound invocation
      // could change Git state before the authorized push reaches Git.
      if (commands.length !== 1 || !standalonePush(invocation) || push.remote !== "origin" || targets.refs.length !== 1)
        return productionTag;
      const fullTag = "refs/tags/" + tag;
      const tagSource = ref === fullTag ? source : implicit && unambiguousLocalTag(dir, tag) ? fullTag : "";
      if (!approvedTag(root, cfg, dir, tag, tagSource, session)) return productionTag;
    }
  }
  return null;
}
