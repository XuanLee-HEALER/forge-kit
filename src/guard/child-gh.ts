import { checkoutEnvironment, runGit, runProcess } from "../git/git";
import { childProtectedBranch } from "../ledger/child-policy/child-delivery";
import { extractGhPrSubcommand, parseGhPrArgs, parseGhRepoSpec } from "../command-analysis/gh-remote";
import { qualifyGhRepoSpec } from "../workbench/gh-host";
import { repoOrigin } from "../git/remote";
import type { ShellInvocation } from "../command-analysis/shell-ast";

const unknownTarget = "子任务无法确定 PR 目标，请明确指定安全的仓库与分支。";

/** Retain the effective PR selector and repository from gh merge options. */
function mergeTarget(args: string[]) {
  let repo: string | undefined;
  let selector: string | undefined;
  let operandsOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (operandsOnly || !arg.startsWith("-")) {
      if (selector) return;
      selector = arg;
      continue;
    }
    if (arg === "--") {
      operandsOnly = true;
      continue;
    }
    if (arg === "-h" || /^(?:--help)(?:=(?:true|1))?$/.test(arg)) return { help: true };
    const match = /^(--[^=]+)(?:=([\s\S]*))?$/.exec(arg);
    const key = match?.[1] ?? arg.slice(0, 2);
    if (
      [
        "-R",
        "--repo",
        "-b",
        "--body",
        "-F",
        "--body-file",
        "-t",
        "--subject",
        "--author-email",
        "--match-head-commit",
      ].includes(key)
    ) {
      const value = match ? (match[2] ?? args[++i]) : arg.slice(2).replace(/^=/, "") || args[++i];
      if (!value) return;
      if (key === "-R" || key === "--repo") repo = value;
    } else if (
      !/^--(?:admin|auto|delete-branch|disable-auto|merge|rebase|squash)(?:=(?:true|false|1|0))?$/.test(
        arg,
      ) &&
      !/^-[dmrs]+$/.test(arg)
    )
      return;
  }
  return { repo, selector };
}

/** Check the actual or prospective base of an identifiable gh PR mutation. */
export function childPrDenial(call: ShellInvocation, cwd: string | null, protectedBranches: string[]) {
  const { prefix, words } = call;
  const pr = extractGhPrSubcommand(["gh", ...prefix.args]);
  if (!pr || !["create", "new", "edit", "merge"].includes(pr.subcmd)) return null;
  const target: { base?: string; selector?: string } = {};
  const edit = pr.subcmd === "edit";
  const args =
    pr.subcmd === "merge" ? undefined : parseGhPrArgs(pr.subArgs, edit, undefined, undefined, target);
  const merge = pr.subcmd === "merge" ? mergeTarget(pr.subArgs) : undefined;
  const dynamic = words.some((word) => word.hasExpansion && !word.staticHomePath);
  if (!dynamic && (merge?.help || args?.help || args?.dryRun)) return null;
  if (!dynamic && edit && !args?.parseError && target.base === undefined) return null;
  if (dynamic || (!args && !merge) || args?.parseError) return unknownTarget;
  const denied = (base: string) => "子任务不能创建或合并面向主分支的 PR，或将 PR 改到该分支：" + base;
  if (target.base && childProtectedBranch(target.base, protectedBranches)) return denied(target.base);
  if (!cwd) return unknownTarget;

  const effective = prefix.effective;
  let env = checkoutEnvironment();
  for (const key of [
    "GH_REPO",
    "GH_HOST",
    "GH_CONFIG_DIR",
    "GH_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "HOME",
    "XDG_CONFIG_HOME",
  ])
    if (effective(key)) env = { ...env, [key]: effective(key) };
  const readGh = (args: string[]) => {
    const result = runProcess(["gh", ...args], { cwd, env, timeoutMs: 1600 });
    try {
      if (!result.code && !result.termination) return JSON.parse(result.stdout);
    } catch {
      // Malformed output does not establish the destination.
    }
  };
  const rawRepo = args?.repo ?? merge?.repo ?? effective("GH_REPO");
  const selectedRepo = rawRepo ? qualifyGhRepoSpec(rawRepo, effective, cwd) : undefined;
  const repoOption = selectedRepo ? ["--repo", selectedRepo] : [];
  const selectedIdentity = selectedRepo ? parseGhRepoSpec(selectedRepo) : undefined;
  if (selectedRepo && !selectedIdentity) return unknownTarget;
  const origin = repoOrigin(cwd);
  const isOrigin =
    !selectedIdentity ||
    (origin?.host === selectedIdentity.host &&
      origin.owner === selectedIdentity.owner &&
      origin.repo === selectedIdentity.repo);
  let base = target.base;
  let defaultBranch: string | undefined;
  let prUrl = edit ? target.selector : merge?.selector;
  if (merge) {
    const fact = readGh([
      "pr",
      "view",
      "--json",
      "baseRefName,url",
      ...repoOption,
      ...(merge.selector ? ["--", merge.selector] : []),
    ]);
    base = fact?.baseRefName;
    if (typeof base !== "string" || !base) return unknownTarget;
    if (childProtectedBranch(base, protectedBranches)) return denied(base);
    if (typeof fact.url !== "string" || !fact.url.startsWith("https://")) return unknownTarget;
    prUrl = fact.url;
  } else if (!base && isOrigin) {
    const head =
      args?.head?.split(":").at(-1) ??
      runGit(cwd, ["symbolic-ref", "--short", "HEAD"], 1000).stdout.trimEnd();
    if (head)
      base =
        runGit(cwd, ["config", "--get", "branch." + head + ".gh-merge-base"], 1000).stdout.trimEnd() ||
        undefined;
  }
  // A PR URL selects its own repository. Never fall back to the checkout's default in that case.
  if (prUrl?.includes("://")) {
    const urlRepo = /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+\/?(?:[?#].*)?$/.exec(prUrl)?.[1];
    if (!urlRepo) return unknownTarget;
    defaultBranch = readGh(["repo", "view", urlRepo, "--json", "defaultBranchRef"])?.defaultBranchRef?.name;
    if (typeof defaultBranch !== "string" || !defaultBranch) return unknownTarget;
  }
  defaultBranch ||= readGh([
    "repo",
    "view",
    ...(selectedRepo ? [selectedRepo] : []),
    "--json",
    "defaultBranchRef",
  ])?.defaultBranchRef?.name;
  if (typeof defaultBranch !== "string" || !defaultBranch) return unknownTarget;
  base ??= defaultBranch;
  if (!base) return unknownTarget;
  return childProtectedBranch(base, protectedBranches, defaultBranch) ? denied(base) : null;
}
