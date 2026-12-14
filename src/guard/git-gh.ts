import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { runGit } from "../git/git";
import { childProtectedBranch } from "../ledger/child-delivery";
import { proveTagRange, RangeError as GitRangeError, readRangeOrigin } from "../git/git-range";
import { checkoutOriginHash } from "../ledger/git-pin";
import { canonicalRepoPath, type WorkbenchConfig } from "../workbench/config";
import { relativePathWithin } from "../shared/fs-safe";
import {
  extractGitSubcommand,
  getCanonicalGitCommonDir,
  gitPushTargets,
  requestsForcedPush,
  resolveGitDirFlags,
  resolveGitPushTargets,
  resolveImplicitBranchPush,
  resolveLocalCommit,
  unambiguousLocalTag,
} from "../shared/git-cmd";
import { inspectShell, originalShellCall, type ShellInvocation } from "../shared/shell-ast";
import { shellWord } from "../shared/shell-words";
import {
  loadApprovedRunbooksForSession,
  readTagRegistrations,
  type DeferredTagApproval,
} from "./runbook-state";

export function checkGitPhysicalFuse(cmd: string | ShellInvocation[], cfg: WorkbenchConfig): string | null {
  const commands = typeof cmd === "string" ? inspectShell(cmd, process.cwd()) : cmd;
  for (const { prefix, words } of commands) {
    if (prefix.bin !== "git") continue;
    const git = extractGitSubcommand(["git", ...prefix.args]);
    if (!git) continue;
    if (words.some((word) => word.value === git.subcmd && word.hasExpansion))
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
    if (
      ["push", "checkout", "add", "commit", "stash", "clean"].includes(git.subcmd) &&
      words.some((word) => word.hasExpansion && /[$`]/.test(word.value))
    )
      return "物理保险丝：无法确定 Git 写入参数。";
  }
  return null;
}

const unknownPush = "物理保险丝：无法确定 Git push 目标 ref，请明确指定普通分支。";
const protectedBranch = "物理保险丝：禁止直接推送受保护分支，请使用经批准的 forge ship。";
const productionTag = "物理保险丝：推送生产标签需要当前会话对该标签、仓库和提交的批准。";
const registeredTag = "物理保险丝：推送已登记标签需要当前会话对该标签、仓库和范围的批准。";
const tagLedgerUnavailable = "物理保险丝：无法读取标签登记账本（fail-closed）。";
const tagProofTimeout = "物理保险丝：标签范围证明超时，已拒绝推送。";
function standalonePush(invocation: ShellInvocation) {
  const call = originalShellCall(invocation);
  if (!call) return false;
  const { node, source } = call;
  const stmt = source.ast.stmts;
  if (
    stmt.length !== 1 ||
    stmt[0] !== node ||
    node.redirs.length ||
    node.background ||
    node.coprocess ||
    node.negated ||
    node.cmd?.type !== "CallExpr" ||
    node.cmd.assigns.length
  )
    return false;
  const program = shellWord(node.cmd.args[0], source).value;
  if (program === "git") return true;
  const git = isAbsolute(program) && Bun.which("git");
  return !!git && realpathSync(program) === realpathSync(git);
}

function approvedTag(
  root: string,
  repo: string,
  dir: string,
  tag: string,
  source: string,
  deadline: number,
  session?: string | null,
) {
  const ref = source && resolveLocalCommit(dir, source);
  if (!session?.trim() || !ref) return false;
  const originHash = checkoutOriginHash(dir, 1000);
  return (
    !!originHash &&
    loadApprovedRunbooksForSession(root, session, { repo, tag, commit: ref, originHash }, deadline).length > 0
  );
}

function checkDeferredTag(
  root: string,
  repo: string,
  dir: string,
  tag: string,
  approvals: DeferredTagApproval[],
  deadline: number,
  session?: string | null,
) {
  if (!approvals.length) return registeredTag;
  let origin: ReturnType<typeof readRangeOrigin>;
  try {
    origin = readRangeOrigin(dir);
  } catch {
    return Date.now() >= deadline ? tagProofTimeout : "物理保险丝：无法核对标签的 origin 读取和推送地址。";
  }
  let failure: string | undefined;
  for (const { action, id, hash } of approvals) {
    if (action.resource !== origin.resource || action.origin_hash !== origin.hash) continue;
    try {
      proveTagRange(
        dir,
        tag,
        action.base_oid,
        action.prs.map((pr) => pr.scope),
        deadline,
      );
      const fresh = readTagRegistrations(root, repo, session, deadline, id);
      if (fresh.kind === "error") return Date.now() >= deadline ? tagProofTimeout : tagLedgerUnavailable;
      if (!fresh.tags.get(tag)?.approved.some((approval) => approval.id === id && approval.hash === hash))
        return registeredTag;
      const currentOrigin = readRangeOrigin(dir);
      if (currentOrigin.hash !== origin.hash)
        return "物理保险丝：标签的有效 origin 地址发生变化，请重新建单并批准。";
      return null;
    } catch (error) {
      if (Date.now() >= deadline || (error instanceof GitRangeError && error.kind === "budget"))
        return tagProofTimeout;
      failure ??=
        error instanceof GitRangeError && error.kind === "range"
          ? "物理保险丝：标签变更超出或缺少获批 PR 范围，请按实际范围重新建单并批准。"
          : "物理保险丝：标签范围证据或本地 Git 对象不足，补齐后可重试。";
    }
  }
  return failure ?? "物理保险丝：标签的有效 origin 地址与批准不一致，请重新建单并批准。";
}

/**
 * Match the checkout’s Git common directory to a registered repository. If discovery yields
 * no metadata, fall back to containment under a registered path. Return null without a match.
 */
function repoForPush(root: string, dir: string, repos: Set<string>) {
  const common = getCanonicalGitCommonDir(dir);
  if (common) {
    const repo = canonicalRepoPath(root, dirname(common));
    if (repos.has(repo)) return repo;
    for (const configured of repos) {
      if (getCanonicalGitCommonDir(resolve(root, configured)) === common) return configured;
    }
  }
  // If repository discovery fails inside an applicable checkout, it cannot
  // establish that the registration policy does not apply.
  if (!common) {
    for (const repo of repos) {
      const below = relativePathWithin(resolve(root, repo), dir);
      if (below !== null && !below.startsWith("..")) return repo;
    }
  }
  return null;
}

function onlyCheckoutFlags(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-C") i++;
    else if (!args[i].startsWith("-C")) return false;
  }
  return true;
}

function possibleTagDestinations(dir: string, source: string, ref: string, implicit: boolean) {
  const tag = ref.startsWith("refs/tags/")
    ? ref.slice(10)
    : ref.startsWith("refs/")
      ? ""
      : ref.replace(/^tags\//, "");
  const names = new Set(tag ? [tag] : []);
  // With an implicit destination, Git can use the namespace of the resolved
  // source. A fully written ref may still DWIM to another ref when absent.
  if (
    implicit &&
    source &&
    source !== "HEAD" &&
    (source !== ref ||
      !ref.startsWith("refs/") ||
      runGit(dir, ["show-ref", "--verify", "--quiet", ref], 1000).code !== 0)
  )
    names.add(source);
  return [...names];
}

function childPushDefault(dir: string, remote: string): string | null {
  const target = /^ref: refs\/heads\/(.+)\tHEAD$/m;
  const urls = runGit(dir, ["remote", "get-url", "--push", "--all", remote], 1000);
  const destinations = urls.stdout.trimEnd().split("\n");
  if (!urls.code && destinations.length !== 1) throw new Error("子任务无法确定唯一推送目标。");
  if (!urls.code) {
    const read = runGit(dir, ["remote", "get-url", remote], 1000);
    if (read.stdout === urls.stdout) {
      const tracked = runGit(dir, ["symbolic-ref", "--quiet", "refs/remotes/" + remote + "/HEAD"], 1000);
      const prefix = "refs/remotes/" + remote + "/";
      if (!tracked.code && tracked.stdout.startsWith(prefix))
        return tracked.stdout.trimEnd().slice(prefix.length);
    }
  }
  const live = runGit(
    dir,
    ["ls-remote", "--symref", "--", urls.code ? remote : destinations[0], "HEAD"],
    1000,
  );
  // A different push URL or remote may have its own default branch.
  return live.code || live.termination ? null : (target.exec(live.stdout)?.[1] ?? null);
}

export function checkGitPushTargets(
  root: string,
  commands: ShellInvocation[],
  cfg: WorkbenchConfig,
  session?: string | null,
  deadline = Date.now() + 6800,
  childPushes: ReadonlySet<ShellInvocation> = new Set(),
): string | null {
  const branches = new Set(cfg.guard.protected_branches.map((ref) => ref.replace(/^refs\/heads\//, "")));
  const tags = cfg.guard.prod_tag_patterns.map((pattern) => new RegExp(pattern));
  const repos = new Set(cfg.repos.map((repo) => canonicalRepoPath(root, repo)));
  if (!branches.size && !tags.length && !repos.size && !childPushes.size) return null;
  const cache = new Map<string, ReturnType<typeof readTagRegistrations>>();
  for (const invocation of commands) {
    const { prefix, words, cwds } = invocation;
    if (prefix.bin !== "git") continue;
    const git = extractGitSubcommand(["git", ...prefix.args]);
    if (!git || git.subcmd !== "push") continue;
    const child = childPushes.has(invocation);
    let push = gitPushTargets(git.subArgs);
    if (push?.dryRun) continue;
    const dir = resolveGitDirFlags(
      cwds.length === 1 ? cwds[0] : null,
      [...prefix.dirs, ...git.gitDirFlags],
      true,
    );
    const repo = dir && repos.size ? repoForPush(root, dir, repos) : null;
    if (!child && !branches.size && !tags.length && !repo && dir && !git.hasUnsafeGlobalOverride) continue;
    if (!push || push.wide) return unknownPush;
    const shellPrefix = words.slice(0, words.length - prefix.args.length - 1);
    if (
      git.hasUnsafeGlobalOverride ||
      git.configs.length ||
      words.some((word) => word.hasExpansion) ||
      shellPrefix.some((word) => /^(?:GIT_[A-Z0-9_]+|HOME|XDG_CONFIG_HOME)=/.test(word.value))
    )
      return unknownPush;
    if (child && dir && !push.refs.length) push = resolveImplicitBranchPush(dir, push);
    if (!push?.remote || !push.refs.length) return unknownPush;
    const targets = dir && resolveGitPushTargets(dir, push);
    if (!targets) return unknownPush;
    let defaultBranch: string | null = null;
    if (child) {
      const mirror = runGit(dir, ["config", "--type=bool", "--get", "remote." + push.remote + ".mirror"]);
      if (mirror.stdout.trim() === "true" || mirror.code > 1) return unknownPush;
      defaultBranch = childPushDefault(dir, push.remote);
      if (!defaultBranch) return unknownPush;
    }
    if (targets.followTags && tags.length) return productionTag;
    function registrations() {
      if (!repo) return undefined;
      const state = cache.get(repo) ?? readTagRegistrations(root, repo, session, deadline);
      cache.set(repo, state);
      return state;
    }
    if (targets.followTags) {
      const state = registrations();
      if (state?.kind === "error") return tagLedgerUnavailable;
      if (state?.tags.size) return registeredTag;
    }
    for (const { source, destination: ref, implicit } of targets.refs) {
      const branch = ref.startsWith("refs/heads/")
        ? ref.slice(11)
        : ref.startsWith("refs/")
          ? ""
          : ref.replace(/^heads\//, "");
      if (child && branch && childProtectedBranch(branch, cfg.guard.protected_branches, defaultBranch))
        return "子任务不能推送到主分支：" + branch;
      if (branches.has(branch)) return protectedBranch;
      const names = possibleTagDestinations(dir, source, ref, implicit);
      if (!names.length) continue;
      const state = registrations();
      if (state?.kind === "error") return Date.now() >= deadline ? tagProofTimeout : tagLedgerUnavailable;
      for (const tag of names) {
        const production = tags.some((pattern) => pattern.test(tag));
        if (child && production) return "子任务不能推送生产标签：" + tag;
        const registration = state?.tags.get(tag);
        if (!production && !registration) continue;
        const denial = production ? productionTag : registeredTag;
        // Compound commands could change local tag state before Git uses it.
        if (commands.length !== 1 || !standalonePush(invocation))
          return "物理保险丝：推送生产标签必须作为独立单条 git push 命令执行，禁止与 &&、;、管道或重定向拼接。";
        if (!repo || push.remote !== "origin" || targets.refs.length !== 1) return denial;
        const fullTag = "refs/tags/" + tag;
        if (registration) {
          if (
            git.subArgs.length !== 2 ||
            git.subArgs[0] !== "origin" ||
            git.subArgs[1] !== fullTag ||
            !onlyCheckoutFlags(prefix.args.slice(0, -3))
          )
            return registeredTag;
          // A completed, revoked or expired plan no longer competes with a fresh
          // explicit approval for this exact tag and commit. Its registration
          // still prevents the unrestricted non-production fallback.
          if (!registration.active && approvedTag(root, repo, dir, tag, fullTag, deadline, session)) continue;
          const failure = checkDeferredTag(root, repo, dir, tag, registration.approved, deadline, session);
          if (failure) return failure;
        } else {
          const tagSource =
            ref === fullTag
              ? source
              : ref === tag && implicit && unambiguousLocalTag(dir, tag)
                ? fullTag
                : "";
          if (!approvedTag(root, repo, dir, tag, tagSource, deadline, session)) return denial;
        }
      }
    }
  }
  return null;
}
