import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { Ledger } from "../ledger/store";

const CORE_RULES = `[Workbench Post-Compact Rules]
- 继续执行前，核对当前任务的冻结规格（.workbench/specs/<task-id>/）和 AGENTS.local.md。不得凭压缩摘要猜测需求或私改范围。
- 首轮派发 scanner、analyst、implementer、reviewer 时，均显式使用 fork_turns="none"。implementer 限单阶段或单轮修复。跨阶段、跨天或复修超过 1 轮时，以 fork_turns="none" 新开干净会话。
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

function readLocalRules(workbenchRoot: string): string {
  try {
    const root = realpathSync(workbenchRoot);
    const path = realpathSync(join(workbenchRoot, "AGENTS.local.md"));
    const relativePath = relative(root, path);
    if (
      !relativePath ||
      relativePath === ".." ||
      relativePath.startsWith(".." + sep) ||
      isAbsolute(relativePath)
    ) {
      return "";
    }
    // Read the checked descriptor even if a sync replaces the rules file mid-hook.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile() || realpathSync(path) !== path) return "";
      const body = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)).trim();
      return body ? `[Workbench Local Rules (AGENTS.local.md)]\n${truncateLocalRules(body)}` : "";
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

export function formatPostCompactMessage(workbenchRoot: string, ledgerEnabled: boolean): string {
  const sections = [CORE_RULES];
  const localRules = readLocalRules(workbenchRoot);
  if (localRules) sections.push(localRules);

  if (ledgerEnabled) {
    const ledger = new Ledger(workbenchRoot);
    try {
      const summary = ledger.formatCompactContext(8);
      if (summary) sections.push(summary);
    } finally {
      ledger.closeDb();
    }
  }

  return sections.join("\n\n");
}
