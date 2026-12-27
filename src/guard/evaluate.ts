import { GUARD_REPLY_MARGIN_MS, GUARD_TIMEOUT_MESSAGE, guardDeadline } from "./budget";
export { GUARD_BUDGET_MS, GUARD_TIMEOUT_MESSAGE } from "./budget";
import { redactSecrets } from "../shared/redact";
import {
  collectProdDbHosts,
  findWorkbenchRoot,
  loadWorkbenchConfig,
  usesDefaultSensitiveInfraPolicy,
} from "../workbench/config";
import { checkGitPhysicalFuse, checkGitPushTargets } from "./git-gh";
import { inspectShell, sqlClients, type ShellInvocation } from "../command-analysis/shell-ast";
import { loadApprovedRunbooksForSession } from "./runbook-state";
import { checkSpecAndTestLocks } from "./spec-lock";
import { checkProdDb, isHttpWriteCommand } from "./sql-http";
import { TargetResolutionError, writeTargets } from "./write-targets";
import { checkLedgerTamper } from "./tamper";
import { checkPrTemplate } from "./pr-template";
import { checkCommitPolicy, commitExpansionFeedback } from "./commit-policy";
import {
  emitPreToolUseDeny,
  extractShellCommand,
  extractToolWorkdir,
  readHookStdinStrict,
  type CodexHookInput,
} from "../hook-protocol/hook-io";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { withinProcessDeadline } from "../git/git";
import { childTaskCalls, childTaskDenial } from "./child-task";
import {
  beginBreakGlassCommand,
  breakGlassSession,
  canUseBreakGlass,
  readBreakGlass,
} from "../ledger/break-glass";
import { checkBreakGlassLock } from "./break-glass-lock";
import { isSensitiveKubectl } from "./kubectl";
import { checkRunsCheckout } from "./runs-checkout";

/** Evaluate the hook within the public deadline, reserving time to return a denial. */
export function evaluatePreToolUse(
  workbenchRoot: string,
  input: CodexHookInput,
  hardDeadline = guardDeadline(),
): string | null {
  const deadline = hardDeadline - GUARD_REPLY_MARGIN_MS;
  if (Date.now() >= deadline) return GUARD_TIMEOUT_MESSAGE;
  const reason = withinProcessDeadline(deadline, () => evaluatePolicies(workbenchRoot, input, deadline));
  if (Date.now() >= hardDeadline) return GUARD_TIMEOUT_MESSAGE;
  return reason ?? (Date.now() >= deadline ? GUARD_TIMEOUT_MESSAGE : null);
}

function evaluatePolicies(workbenchRoot: string, input: CodexHookInput, deadline: number): string | null {
  const cfg = loadWorkbenchConfig(workbenchRoot);
  const mode = readBreakGlass(workbenchRoot);
  const active = mode?.status === "ACTIVE" ? mode : null;

  const cmd = extractShellCommand(input);
  const toolWorkdir = extractToolWorkdir(input);
  const directoryRemovals = new Set<string>();
  let commands: ShellInvocation[], targets: string[];
  try {
    commands = cmd ? inspectShell(cmd, toolWorkdir) : [];
  } catch {
    return "安全守卫（fail-closed）：shell 语法或命令解析失败，请检查引号并使用明确的静态命令和字面路径。";
  }
  try {
    targets = writeTargets(input, commands, directoryRemovals, Boolean(active));
  } catch (error) {
    // Only our closed set of diagnostics is safe to display. OS errors may include paths.
    const reason = error instanceof TargetResolutionError ? error.message : "无法确定写入目标";
    return `安全守卫（fail-closed）：${reason}，请使用明确的静态命令和绝对字面路径。`;
  }

  const tamper = checkLedgerTamper(workbenchRoot, input, cfg, commands, targets, Boolean(active));
  if (tamper) return tamper;
  const specLock = checkSpecAndTestLocks(workbenchRoot, input, cfg, commands, targets, directoryRemovals);
  if (specLock) return specLock;
  if (active) {
    const lock = checkBreakGlassLock(workbenchRoot, cfg, active, input, commands, targets);
    if (lock) return lock;
  }
  const tool = input.tool_name?.toLowerCase().split(/__|\./).at(-1);
  if (tool === "request_user_input" || tool === "request_user_input_async") {
    const { rexAskAvailable } = require("../rex/status") as typeof import("../rex/status");
    if (rexAskAvailable(deadline, input.cwd ?? process.cwd()))
      return "当前 Rex 已启用原生问答，请使用 forge ask。";
  }
  if (!cmd) return null;
  const checkout = checkRunsCheckout(workbenchRoot, commands, cmd, toolWorkdir);
  if (checkout) return checkout;
  const privileged = active ? canUseBreakGlass(active, breakGlassSession(input)) : false;
  const refusal = privileged
    ? emergencyShellDenial(workbenchRoot, input, cfg, commands, toolWorkdir, deadline)
    : ordinaryShellDenial(workbenchRoot, input, cfg, commands, cmd, toolWorkdir, deadline);
  if (refusal) return refusal;
  if (cfg.hasCommitPolicy) {
    const commit = checkCommitPolicy(workbenchRoot, commands);
    if (commit) return commit;
  }
  if (Date.now() >= deadline) return GUARD_TIMEOUT_MESSAGE;
  if (active) beginBreakGlassCommand(workbenchRoot, active, input, cmd, toolWorkdir, privileged);
  return null;
}

/** Retain scope and safety checks outside the enumerated emergency exemptions. */
function emergencyShellDenial(
  root: string,
  input: CodexHookInput,
  cfg: ReturnType<typeof loadWorkbenchConfig>,
  commands: ShellInvocation[],
  workdir: string,
  deadline: number,
): string | null {
  if (commands.some(({ prefix, uncertainScript }) => prefix.ambiguous || uncertainScript))
    return "安全守卫无法确定 shell 包装命令参数（fail-closed）。";
  const children = childTaskCalls(root, cfg, commands, workdir, input.session_id, deadline);
  return childTaskDenial(root, cfg, commands, children, workdir, input.session_id, deadline);
}

/** Apply the established operational restrictions to normal and non-privileged requests. */
function ordinaryShellDenial(
  workbenchRoot: string,
  input: CodexHookInput,
  cfg: ReturnType<typeof loadWorkbenchConfig>,
  commands: ShellInvocation[],
  cmd: string,
  toolWorkdir: string,
  deadline: number,
): string | null {
  const prodHosts = collectProdDbHosts(workbenchRoot, cfg, { strict: true });
  if (
    cfg.guard.require_prod_db_hosts &&
    !prodHosts.length &&
    (commands.some((call) => sqlClients.has(call.prefix.bin ?? "")) || isHttpWriteCommand(commands))
  ) {
    return "物理保险丝（fail-closed）：工作台已启用 require_prod_db_hosts，但未配置任何 prod_db_hosts，拒绝执行数据库/HTTP 写命令直至补齐配置。";
  }
  const git = checkGitPhysicalFuse(
    commands,
    cfg,
    cfg.hasCommitPolicy ? (call) => commitExpansionFeedback(workbenchRoot, call) : undefined,
  );
  if (git) return git;
  for (const {
    prefix: { bin, args },
    words,
  } of commands) {
    const invocation = [bin, ...args].join(" ");
    if (
      (bin === "kubectl" && usesDefaultSensitiveInfraPolicy(cfg.guard) && isSensitiveKubectl(args)) ||
      cfg.guard.sensitive_infra_patterns.some((pattern) => new RegExp(pattern, "i").test(invocation))
    )
      return "安全护栏：命中实例敏感基础设施策略 (secret / raw / port-forward / Redis)。";
    if (
      (bin === "kubectl" || bin === "redis-cli") &&
      words.some(
        (word, index) => word.hasExpansion && (!word.staticHomePath || index < words.length - args.length),
      )
    )
      return "安全护栏：无法确定敏感基础设施命令参数。";
  }

  for (const pattern of cfg.guard.custom_block_patterns ?? []) {
    if (new RegExp(pattern, "i").test(cmd)) return "安全护栏：命令命中 guard.custom_block_patterns。";
  }
  const childCalls = childTaskCalls(workbenchRoot, cfg, commands, toolWorkdir, input.session_id, deadline);
  const childDenial = childTaskDenial(
    workbenchRoot,
    cfg,
    commands,
    childCalls,
    toolWorkdir,
    input.session_id,
    deadline,
  );
  if (childDenial) return childDenial;
  const push = checkGitPushTargets(workbenchRoot, commands, cfg, input.session_id, deadline, childCalls);
  if (push) return push;
  const db = checkProdDb(
    commands,
    prodHosts,
    toolWorkdir,
    () => (childCalls.size ? [] : loadApprovedRunbooksForSession(workbenchRoot, input.session_id)),
    workbenchRoot,
  );
  const existing =
    db ??
    (commands.some(({ prefix, uncertainScript }) => prefix.ambiguous || uncertainScript)
      ? "安全守卫无法确定 shell 包装命令参数（fail-closed）。"
      : null);
  return existing ?? (cfg.hasPrTemplate ? checkPrTemplate(workbenchRoot, commands) : null);
}

function logGuardError(root: string, err: unknown): void {
  try {
    const logPath = join(root, ".workbench", "ledger", "hook-errors.log");
    mkdirSync(dirname(logPath), { recursive: true });
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    appendFileSync(logPath, `${new Date().toISOString()} [guard] ${msg}\n`);
  } catch {
    // Ignore log failure
  }
}

export async function runGuardCli(deadline = guardDeadline(true)): Promise<void> {
  const parsed = await readHookStdinStrict();
  if (!parsed.ok) {
    // Fail-closed on malformed hook input so high-risk tools never bypass silently.
    emitPreToolUseDeny(`安全守卫输入解析失败（fail-closed）：${parsed.error}`);
    return;
  }
  if (!parsed.input) return;

  const root = findWorkbenchRoot(parsed.input.cwd);
  try {
    const denyReason = evaluatePreToolUse(root, parsed.input, deadline);
    if (denyReason) {
      emitPreToolUseDeny(denyReason);
    }
  } catch (err) {
    logGuardError(root, err);
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
    emitPreToolUseDeny(`安全守卫执行异常（fail-closed，防止高风险操作被静默放行）：${safeMsg}`);
  }
}
