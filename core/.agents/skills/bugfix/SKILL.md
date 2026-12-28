---
name: bugfix
description: 收到 QA 缺陷、生产缺陷或报警时，先在对应环境只读诊断，再按影响修复并验证。
---

# 缺陷诊断与修复

**输入**为报告、问题发生的环境和版本、实际与预期行为、适用的任务和规格。

普通问题和裁决在 Rex 且 `forge rex status --json` 显示 `ask_attemptable: true` 时优先使用同步 `forge ask --json`（参数见 `forge ask --help`），只采用 `answered` 的完整答案。`ask_available: true` 表示客户端能力已证实，Guard 才会强制分流。非 Rex 或原生能力不可用时优先用 `request_user_input` 或 `request_user_input_async`，或单独简短提问并立即结束本轮。取消或超时须尊重操作者意图，禁止代选。

在索取 `确认规格 <task-id>` 或 `confirm spec <task-id>` 前，先在实际工作台根运行 `forge doctor --json`，检查 `hooks_trust`。若 `checked: true` 且 `trustedCount < totalCount`，先停在确认门槛并说明恢复步骤：若在已打开的 Codex 会话内刚初始化，当前会话无法发现新建的 `.codex/hooks.json`，须退出并运行 `codex resume -C <dir> <session_id>`，或在实际工作台目录新开会话，再通过 `/hooks` 或 Codex Desktop Settings → Hooks 审查并信任。待信任后复查 doctor JSON，再索取确认。未检查或诊断失败不能宣称已授信，诊断结果不能替代人工单行见证及账本确认。

Forge 审批短语仅由操作者在有权主会话单独发送一行，或由 Rex 的 Forge: Approve Pending… 面板经操作者明确确认后提交该单行；均须核对既有 UserPromptSubmit 人工见证与账本结果。禁用 `forge ask`、`request_user_input` 或 `request_user_input_async` 收集这些短语。

涉及鉴权、测试或验收辅助、环境边界时，先查实际代码控制点，再据证据判断风险。禁止未读代码直接拒绝；严格遵守操作者明确的安全与交付边界，禁止擅加白名单等未请求限制。

多步常规 Git/PR 操作、lint 和格式修复循环、收尾清理以及实例声明的确定性运维或通知 SOP 打包派给 `executor`，首次派发显式使用 `fork_turns="none"`。广度只读检索和日志整理交给 `scanner`，单条轻量命令和主会话审批及绑定执行由主控负责。

按目标仓和拟改路径运行 `forge apply check --repo <repo> --path <path> --json`：UNCHANGED 可直接读卡了解已提交版本，涉及未提交改动时核对工作树差异，CHANGED 或 BROKEN 交给 apply 复核，UNMAPPED 的长期关注域或复杂陌生域用 focus 快绘，一次性小修可跳过建卡。工程约定记录一次；仅在核心实体、入口、边界变化或发现未记录禁区时回写实例卡并更新已核验 SHA。

1. 优先用 `forge rt list --json` 核对可用原语和只读保障并在该环境取证，或用 `forge instance list --json` 查找实例只读诊断阶段、核对来源后运行 `forge instance run <stage-id>`。缺入口或权限时报告环境、缺失事实及需要的只读能力。避免跨环境推断或取得写凭据。需要委派时，用命名角色 `scanner` 定位入口和只读证据，用命名角色 `analyst` 分析触发条件与影响。实施与测试分别派给独立的 `implementer`。首次派发 `scanner`、`analyst` 和每位 `implementer` 时均显式使用 `fork_turns="none"`。修复评审按 review 的实例策略从 `reviewer-business`、`reviewer-quality`、`reviewer-simplify` 和 `reviewer-comments` 中选择适用角色。
   `implementer` 跨阶段、跨天或复修超过 1 轮时，须以 `fork_turns="none"` 新开干净的 `implementer` 会话。
2. 重建触发路径，界定影响、既有承诺和可恢复性。若需改变用户权益或业务承诺，交给 grill 裁决后按 feature 的完整流程推进。
3. 对既有承诺内的缺陷，核对任务和冻结范围。定位技术方案、用例或实现中的具体违反项。存在已冻结产物的实质变化时，经人工确认后执行 `forge ledger amend`，回写遗漏的不变量与回归场景，按影响重冻。新增正式修复任务按 feature 的条件定档。根因明确、修复范围局部单纯、未触及核心不变量或关键契约及业务承诺、且主干已有覆盖时，优先用 `--depth targeted` 建账，以操作者确认的 `scope.md` 冻结。
   完整模式在 `ssot.md`、轻量模式在 `scope.md` 写唯一的二级章节 `## Assumptions & Missing Inputs` 或 `## 假设与缺失输入`。无未确认假设可写 `- NONE`；已确认边界逐条写 `- CONFIRMED: ...`；缺失输入写 `- OPEN: ...`。存在 OPEN 时先向操作者取证，将结论写入正式正文或转为 CONFIRMED，清零后冻结。

4. 独立编写复现及修复后的契约检查，按冻结范围修正实现。新增范围之外的恢复机制、状态机、跨模块重构或其他扩展，须先取得操作者明确授权。自查时对照基线逐项核对 diff 中修改或删除的既有用户可见文案、提示、样式或类名、错误语义和默认行为，仅保留冻结规格明确授权的行为变更。
5. 派发原生评审角色前查 `forge ledger reviews <task-id>`，用 review 复核受影响角色，再用 verify 运行适用环境的回归与集成验证。按 ship 完成授权交付。

登记 blocked 评审时按 review 标尺填写 `--risk L1|L2|L3` 和 `--open-issues Q-1,Q-2`，列全本角色当前未闭合的稳定 ID，闭合后移除，同一问题跨轮不改 ID。回执出现 `circuit_breaker.triggered` 时立即停止自动修补。`reason=convergence_stalled` 时请操作者审视上游抽象或范围边界。触发独立 L3 熔断时仍按 review 说明风险和修复代价。仅在操作者针对本轮明确批准继续后，才可按获准的任务、仓、分支和角色执行 `forge ledger review-resume <task-id> --reason <原因>`（目标参数见 `--help`），原因须如实记录本轮授权。禁止代理自行放行。恢复只重置匹配的熔断计数，未解决的评审阻断仍按原规则处理。操作者可通过 `rw-` 流程人工接受 L1/L2/L3 的不修复处置或原 L3 风险豁免；审批提示保留原等级和影响，批准前不解阻。

**输出与完成条件**为根因、触发条件、修复版本、回归证据和回执。仍缺目标环境证据时标明未证实的结论。
