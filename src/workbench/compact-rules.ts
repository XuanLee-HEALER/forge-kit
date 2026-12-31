import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../shared/fs-safe";
import { redactSecrets } from "../shared/redact";

export const CORE_RULES = `[Workbench Post-Compact Rules]
- 继续执行前，核对当前任务的冻结规格（.workbench/specs/<task-id>/）和 AGENTS.local.md。不得凭压缩摘要猜测需求或私改范围。
- 首轮派发 scanner、analyst、implementer、reviewer、executor 时，均显式使用 fork_turns="none"。implementer 限单阶段或单轮修复。跨阶段、跨天或复修超过 1 轮时，以 fork_turns="none" 新开干净会话。
- 先查 ledger reviews、冻结规格和 review-plan。standard 直派 forge ledger readiness 的必需角色，按需派 reviewer-simplify。partitioned 只派 review-controller。用 followup_task 或 send_message 优先沿原会话复核 H1..H2。
- 登记 blocked 评审遇到收敛熔断（reason: convergence_stalled）时，立即停止自动续修，请操作者审视上游抽象或范围边界。
- 登记 blocked 评审仅触发 L3 熔断（circuit_breaker.triggered: true）时，立即停止自动续修，由操作者裁决续修或走 rw- 批准。
- 仅获操作者本轮明确续修批准后，调用 forge ledger review-resume <task-id> --reason <真实授权>，按获准目标选择 repo/branch/role；禁代理自放行，阻断仍须处理。
- 发现需求矛盾或输入缺失时先停下向操作者取证，禁止自行折中。修改代码前核对目标仓卡和 tech_stack。
- 核对应急状态，ACTIVE 时全局锁、禁委派，按应急规则结账。
- 不可逆动作须获主会话整句人工批准。共享工作树禁止 git add -A、git add .、git stash、git reset、git checkout --、git restore、git commit --amend。`;

export const COMPACT_CONTEXT_MAX_BYTES = 4500;
export const SECTION_SEPARATOR = "\n\n";
export const LOCAL_RULES_HEADER = "[Workbench Local Rules (AGENTS.local.md)]\n";
export const LOCAL_RULES_REREAD = "\n按需重读 AGENTS.local.md 全文";

const startMarker = "<!-- forge:compact-start -->";
const endMarker = "<!-- forge:compact-end -->";
export const MEMORY_RESERVE_BYTES = 1024;
const warningBytes = 4050;
const unmarkedFileWarningBytes = 2000;

type LocalRules = { body: string; fileBytes: number };
type LocalSelection = { body: string; marked: boolean };

/**
 * Read and redact the complete local rules through the verified descriptor. Missing or
 * unsafe paths have no rules. Other read failures propagate for the hook to log generically.
 */
export function readLocalRules(workbenchRoot: string): LocalRules | undefined {
  try {
    const path = realpathWithin(resolve(workbenchRoot), join(workbenchRoot, "AGENTS.local.md"), {
      includeRoot: false,
    });
    if (!path) return;
    const stat = lstatSync(path);
    // Re-read exact identifiers when the filesystem exceeds Number precision.
    const before =
      Number.isSafeInteger(stat.ino) && Number.isSafeInteger(stat.dev)
        ? stat
        : lstatSync(path, { bigint: true });
    if (!before.isFile()) return;
    return withBoundRegularFile<LocalRules | undefined, number | bigint>(path, before, (fd) => {
      if (realpathSync(path) !== path) return;
      const bytes = readFileSync(fd);
      const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { body: redactSecrets(body), fileBytes: bytes.length };
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Select the first complete marker pair, or the whole redacted file for an unmarked fallback. */
export function selectLocalRules(body: string): LocalSelection {
  let start = -1;
  for (const marker of body.matchAll(/<!-- forge:compact-(?:start|end) -->/g)) {
    if (marker[0] === startMarker) {
      start = marker.index + startMarker.length;
    } else if (start !== -1) {
      return { body: body.slice(start, marker.index).trim(), marked: true };
    }
  }
  return { body: body.trim(), marked: false };
}

/** Return a numeric budget warning and remediation for safely readable local rules. */
export function compactBudgetWarning(workbenchRoot: string): string | undefined {
  let rules: LocalRules | undefined;
  try {
    rules = readLocalRules(workbenchRoot);
  } catch {
    return;
  }
  if (!rules) return;

  const { body, marked } = selectLocalRules(rules.body);
  let estimatedBytes = Buffer.byteLength(CORE_RULES + SECTION_SEPARATOR) + MEMORY_RESERVE_BYTES;
  if (body) {
    const reread = marked ? "" : LOCAL_RULES_REREAD;
    estimatedBytes += Buffer.byteLength(SECTION_SEPARATOR + LOCAL_RULES_HEADER + body + reread);
  }
  if (estimatedBytes < warningBytes && (marked || rules.fileBytes <= unmarkedFileWarningBytes)) return;
  return `AGENTS.local.md 原文件 ${rules.fileBytes} 字节，压缩恢复估算 ${estimatedBytes} 字节，上限 ${COMPACT_CONTEXT_MAX_BYTES} 字节。请添加成对标记 ${startMarker} 和 ${endMarker}，或精简规则。`;
}
