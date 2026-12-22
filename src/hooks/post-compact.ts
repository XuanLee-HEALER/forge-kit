import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../shared/fs-safe";
import { redactSecrets } from "../shared/redact";
import { logHookError } from "./diagnostics";
import { readHookMemory } from "./memory-context";

const CORE_RULES = `[Workbench Post-Compact Rules]
- 继续执行前，核对当前任务的冻结规格（.workbench/specs/<task-id>/）和 AGENTS.local.md。不得凭压缩摘要猜测需求或私改范围。
- 首轮派发 scanner、analyst、implementer、reviewer、executor 时，均显式使用 fork_turns="none"。implementer 限单阶段或单轮修复。跨阶段、跨天或复修超过 1 轮时，以 fork_turns="none" 新开干净会话。
- 默认只派发 forge ledger readiness 要求的必需评审角色。仅在要求时派发 reviewer-simplify。同一冻结轮且原会话可续聊时，必须优先用 followup_task 或 send_message 复核 H1..H2。
- 登记 blocked 评审遇到 L3 熔断（circuit_breaker.triggered: true）时，立即停止自动续修，由操作者裁决续修或走 rw- 批准。
- 发现需求矛盾或输入缺失时先停下向操作者取证，禁止自行折中。修改代码前核对目标仓卡和 tech_stack。
- 不可逆动作须获主会话整句人工批准。共享工作树禁止 git add -A、git add .、git stash、git reset、git checkout --、git restore、git commit --amend。`;

const LOCAL_RULES_MAX_BYTES = 16384;
const TRUNCATION_NOTICE = "\n...(已截断，继续前请重读 AGENTS.local.md 全文)";

function truncateLocalRules(body: string): string {
  const bytes = Buffer.from(body, "utf8");
  if (bytes.length <= LOCAL_RULES_MAX_BYTES) return body;

  let end = LOCAL_RULES_MAX_BYTES - Buffer.byteLength(TRUNCATION_NOTICE);
  const newline = bytes.lastIndexOf(0x0a, end);
  if (newline >= 0) {
    end = newline;
  } else {
    // Back up to the start of any UTF-8 character that crosses the limit.
    while ((bytes[end] & 0xc0) === 0x80) end--;
  }
  return bytes.subarray(0, end).toString("utf8").trimEnd() + TRUNCATION_NOTICE;
}

/**
 * Return the labeled, truncated local rules for PostCompact context. Resolve beneath the
 * workbench and verify the opened regular file still matches the inspected identity and path.
 * Missing, empty, unsafe or unreadable rules yield an empty string.
 */
function readLocalRules(workbenchRoot: string): string {
  try {
    const path = realpathWithin(resolve(workbenchRoot), join(workbenchRoot, "AGENTS.local.md"), {
      includeRoot: false,
    });
    if (!path) return "";
    const stat = lstatSync(path);
    // Use exact identifiers on filesystems whose inode or device number exceeds Number precision.
    const before =
      Number.isSafeInteger(stat.ino) && Number.isSafeInteger(stat.dev)
        ? stat
        : lstatSync(path, { bigint: true });
    if (!before.isFile()) return "";
    return withBoundRegularFile<string, number | bigint>(path, before, (fd) => {
      if (realpathSync(path) !== path) return "";
      const body = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)).trim();
      return body
        ? `[Workbench Local Rules (AGENTS.local.md)]\n${truncateLocalRules(redactSecrets(body))}`
        : "";
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      logHookError(workbenchRoot, "PostCompact local rules read failed");
    return "";
  }
}

/** Restore workbench rules even when ledger memory is unavailable or disabled. */
export function formatPostCompactMessage(
  workbenchRoot: string,
  ledgerEnabled: boolean,
  options: { sessionId?: string; cwd?: string; emergencyContext?: string } = {},
): string {
  const sections = [CORE_RULES];
  const localRules = readLocalRules(workbenchRoot);
  if (localRules) sections.push(localRules);

  if (options.emergencyContext) sections.push(options.emergencyContext);

  if (ledgerEnabled) {
    try {
      const summary = readHookMemory(workbenchRoot, options);
      if (summary) sections.push(summary);
    } catch {
      logHookError(workbenchRoot, "PostCompact memory projection failed");
    }
  }

  return sections.join("\n\n");
}
