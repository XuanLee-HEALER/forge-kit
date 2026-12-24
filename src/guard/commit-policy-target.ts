import { join } from "node:path";
import {
  extractGitSubcommand,
  getCanonicalGitCommonDir,
  getGitTopLevel,
  resolveGitDirFlags,
} from "../git/git-cmd";
import { runGit } from "../git/git";
import { relativePathWithin } from "../shared/fs-safe";
import { canonicalizeOsPath } from "../shared/path";
import { locateRepo } from "../workbench/locate-repo";
import type { ShellInvocation } from "../command-analysis/shell-ast";

export type CommitTarget = { cwd: string; checkout: string; repo: string };
export type CommitCandidate = NonNullable<ReturnType<typeof commitCandidate>>;

/** Match the projected Git executable and preserve each argument's shell word by position. */
export function commitCandidate(call: ShellInvocation) {
  const { prefix, words } = call;
  if (prefix.bin !== "git") return;
  const git = extractGitSubcommand(["git", ...prefix.args]);
  if (git?.subcmd !== "commit") return;
  const executable = words.length - prefix.args.length - 1;
  const subcommand = words.length - git.subArgs.length - 1;
  if (words[subcommand]?.hasExpansion) return;
  if (git.globalHelpIndex !== undefined && !words[executable + git.globalHelpIndex]?.hasExpansion) return;
  return {
    call,
    wrapperWords: words.slice(0, executable),
    globalWords: words.slice(executable + 1, subcommand),
    commitWords: words.slice(subcommand + 1),
    gitDirFlags: git.gitDirFlags,
  };
}

/** Resolve an in-scope checkout from static cwd and Git selectors without consulting message files. */
export function commitTargetResolver(root: string, registered: ReadonlySet<string>) {
  const canonicalRoot = canonicalizeOsPath(root, ".");
  const targets = new Map<string, CommitTarget | undefined>();
  return ({ call, wrapperWords, globalWords, gitDirFlags }: CommitCandidate) => {
    const { prefix, cwds } = call;
    if (!canonicalRoot || cwds.length !== 1 || prefix.effective("GIT_COMMON_DIR")) return;
    if (prefix.dirs.some((dir) => wrapperWords.some((word) => word.hasExpansion && word.value.endsWith(dir))))
      return;
    let gitDirFlag: string | undefined;
    for (let i = 0; i < globalWords.length; i++) {
      const flag = globalWords[i].value;
      if (globalWords[i].hasExpansion) return;
      if (flag === "--git-dir" || flag.startsWith("--git-dir=")) {
        const operand = flag === "--git-dir" ? globalWords[++i] : globalWords[i];
        if (!operand || operand.hasExpansion) return;
        gitDirFlag = flag === "--git-dir" ? operand.value : flag.slice("--git-dir=".length);
      } else if (/^-[Cc]$|^--(?:work-tree|namespace|config-env)$/.test(flag)) {
        if (globalWords[++i]?.hasExpansion) return;
      }
    }
    // Environment-selected targets are indeterminate here unless explicitly selected with --git-dir.
    if (gitDirFlag === undefined && prefix.effective("GIT_DIR")) return;
    const cwd = resolveGitDirFlags(cwds[0], [...prefix.dirs, ...gitDirFlags], true);
    if (!cwd) return;
    const gitDir = gitDirFlag === undefined ? undefined : canonicalizeOsPath(cwd, gitDirFlag);
    if (gitDir === null || gitDirFlag === "") return;
    const key = JSON.stringify([cwd, gitDir]);
    if (!targets.has(key)) targets.set(key, resolveTarget(canonicalRoot, registered, cwd, gitDir));
    return targets.get(key);
  };
}

function checkoutGitDir(checkout: string, explicitGitDir?: string): string | null {
  const args = explicitGitDir ? ["--git-dir=" + explicitGitDir] : [];
  const result = runGit(checkout, [...args, "rev-parse", "--absolute-git-dir"], 3000, true);
  return result.code === 0 ? canonicalizeOsPath(checkout, result.stdout.replace(/\n$/, "")) : null;
}

/** Match an explicit Git directory against the actual metadata of the listed worktrees. */
function checkoutForGitDir(cwd: string, gitDir: string): string | null {
  const resolvedDir = checkoutGitDir(cwd, gitDir);
  if (!resolvedDir) return null;
  const result = runGit(
    cwd,
    ["--git-dir=" + resolvedDir, "worktree", "list", "--porcelain", "-z"],
    3000,
    true,
  );
  if (result.code !== 0) return null;
  for (const record of result.stdout.split("\0\0")) {
    const line = record.split("\0", 1)[0];
    if (!line.startsWith("worktree ")) continue;
    const checkout = canonicalizeOsPath(cwd, line.slice("worktree ".length));
    if (checkout && checkoutGitDir(checkout) === resolvedDir) return checkout;
  }
  return null;
}

/** Use the common Git directory for registration, including first commits with no HEAD. */
function resolveTarget(
  root: string,
  registered: ReadonlySet<string>,
  cwd: string,
  explicitGitDir?: string,
): CommitTarget | undefined {
  const target = explicitGitDir ? checkoutForGitDir(cwd, explicitGitDir) : cwd;
  if (!target) return;
  const location = locateRepo(root, target, registered);
  const checkout = location?.checkoutDir ?? getGitTopLevel(target);
  if (!checkout) return;
  const common = getCanonicalGitCommonDir(checkout);
  if (!common) return;
  const repo = relativePathWithin(root, join(common, "..")) ?? undefined;
  if (repo === undefined || !registered.has(repo || ".") || common !== join(root, repo, ".git")) return;
  return { cwd, checkout, repo: repo || "." };
}
