import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CodexHookInput } from "../hook-protocol/hook-io";
import { breakGlassLockMessage, type BreakGlassRecord } from "../ledger/break-glass";
import { isPathWithin } from "../shared/fs-safe";
import { canonicalizeMaybePath } from "../shared/path";
import type { ShellInvocation } from "../command-analysis/shell-ast";
import type { WorkbenchConfig } from "../workbench/config";
import { readGitWorktrees } from "../workbench-ops/wb-git-probe";
import { forgeCallArgs } from "./forge-call";

const ledgerReads = new Set([
  "cost",
  "list",
  "query",
  "readiness",
  "reviews",
  "show",
  "spec-status",
  "stats",
  "status",
  "tip",
  "verify",
  "verify-tip",
]);
const delegationTools = new Set(["agent", "task", "spawn_agent", "followup_task", "send_input"]);

/** Classify Forge command operands from actual calls. Other programs retain ordinary Guard handling. */
function isDevelopmentCall(root: string, call: ShellInvocation) {
  if (call.uncertainScript) return true;
  const args = forgeCallArgs(root, call);
  if (!args) return false;
  const offset = call.words.length - args.length;
  const hasExpansion = (start: number, end?: number) =>
    call.words.slice(start, end).some((word) => word.hasExpansion);
  if (hasExpansion(0, offset + 1)) return true;
  const [command, operation, subcommand] = args;
  if (command === "verify" || command === "ship") return true;
  if (hasExpansion(offset + 1, offset + 2)) return true;
  if (command === "waiver") return !!operation && !["help", "-h", "--help", "list"].includes(operation);
  if (command === "git" && operation === "sweep") return args.includes("--apply") || hasExpansion(offset + 2);
  if (command === "guard" && operation === "break-glass" && ["status", "list", "exit"].includes(subcommand))
    return hasExpansion(offset + 2, offset + 3);
  if (command !== "ledger") return hasExpansion(offset + 2);
  if (!operation || ["help", "-h", "--help"].includes(operation)) return false;
  if (ledgerReads.has(operation)) return false;
  if (operation === "memory") {
    if (args.includes("--refresh")) return true;
    const operands = call.words
      .slice(offset + 2)
      .filter((word) => word.hasExpansion || word.value !== "--json");
    // With one task operand and no other positional words, expanding to --refresh leaves
    // Commander without its required task ID. Unquoted or multi-argument expansion can supply both.
    return (
      operands.some((word) => word.hasExpansion) &&
      !(operands.length === 1 && operands[0].quotedScalarExpansion)
    );
  }
  if (operation === "prune") return args.includes("--apply") || hasExpansion(offset + 2);
  if (hasExpansion(offset + 2, offset + 3)) return true;
  if (operation === "runbook") return !["list", "show", "help", "-h", "--help"].includes(subcommand);
  if (operation === "waiver") return !["list", "help", "-h", "--help"].includes(subcommand);
  if (operation === "release" || operation === "fast-track")
    return !["status", "help", "-h", "--help"].includes(subcommand);
  return true;
}

/** Limit the root repository exception to its own scratch tree, never a nested repository or worktree. */
function touchesRegisteredRepo(root: string, repositories: readonly string[], targets: readonly string[]) {
  if (!targets.length) return false;
  const canonicalRoot = canonicalizeMaybePath(root);
  // A linked scratch tree outside the root does not get the root repository exception.
  const runs = join(canonicalRoot, ".workbench", "runs");
  for (const repo of repositories) {
    const repository = canonicalizeMaybePath(resolve(root, repo));
    const touches = (checkout: string, rootRepo = false) =>
      targets.some((target) => {
        if (isPathWithin(target, checkout)) return true;
        return isPathWithin(checkout, target) && !(rootRepo && target !== runs && isPathWithin(runs, target));
      });
    if (touches(repository, repo === ".")) return true;
    if (!existsSync(join(repository, ".git"))) continue;
    const worktrees = readGitWorktrees(root, repository);
    if (!worktrees) throw new Error("无法检查注册仓库的工作树，拒绝修改文件。");
    if (worktrees.some(({ path }) => path !== repository && touches(canonicalizeMaybePath(path))))
      return true;
  }
  return false;
}

/** Apply the global reverse lock independently of emergency privilege and expiry. */
export function checkBreakGlassLock(
  root: string,
  cfg: WorkbenchConfig,
  active: BreakGlassRecord,
  input: CodexHookInput,
  commands: ShellInvocation[],
  targets: string[],
): string | null {
  const lock = () => breakGlassLockMessage(active);
  const toolName = input.tool_name?.toLowerCase() ?? "";
  const tool = toolName.split(/__|\./).at(-1) ?? "";
  if (delegationTools.has(tool) || (tool === "send_message" && /(?:^|[._])collaboration[._]/.test(toolName)))
    return `${lock()}。保持单轨线性执行，禁止委派。`;
  if (commands.some((call) => isDevelopmentCall(root, call))) return lock();
  if (touchesRegisteredRepo(root, cfg.repos, targets)) return `${lock()}。禁止修改注册仓库和工作树文件。`;
  return null;
}
