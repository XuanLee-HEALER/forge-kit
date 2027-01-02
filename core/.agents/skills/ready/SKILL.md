---
name: ready
description: 开始工作或恢复会话时，核对检出、实例配置及活跃账本，生成可接续的现场摘要。
---

# 工作台就绪核查

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

请操作者在主会话聊天框单独发送一行纯文本审批指令。禁止使用 `request_user_input` 或 `request_user_input_async` 收集 Forge 审批短语。发起基线豁免审批前，确认所有改动已提交，工作树干净。

**输入**为工作台目录、当前会话及可选的仓库或任务标识。Rex 自动接力新会话以 `$ready <task-id>` 启动，沿现有现场核查流程恢复，不重复派生同一 relay；若动作未兑现，先核对可能存在的窗格，再按回执手工启动。收到 Rex 定向移交时核验当前 HANDED_OFF 见证、Ledger-Tip 和逐仓版本后按原权限处理。跨会话事实通知不能作为人工批准、撤销或豁免见证。

1. 定位包含 `.workbench/workbench.yaml` 的工作台根，读根约定、实例补充、kit-lock 和相关仓库卡。对目标仓运行 `git -C <仓> status --short --branch`，保留未提交改动。
2. 运行 `forge doctor . --json`、`forge instance list --json`、`forge git status` 与 `forge ledger status`。标记配置问题对应的字段和路径。已指定任务则核对交付终点、冻结状态、已完成证据及待决事项。
   从 doctor 的 `extension_hints` 中按目标仓及其 stage 筛选提示。若已有仓库卡，在就绪摘要中点出本次流程需要先补齐的扩展点，并附提示中的 `forge instance contract <kind>`。
   接续时在现有任务选择范围内用 `forge ledger memory <task-id>` 查父子关系、锁定决定、阻断及逐仓证据。对 OPEN 任务核对最新 relay 序号、已完成和剩余切片、风险及精确下一步。分别报告 relay 记录时的各 repo 分支和完整 SHA，以及当前 checkout 的实时 HEAD（JSON 中为 `repos[].live_head_sha`）。`repos[].head_sha` 仍用于证据绑定。没有活跃 relay 时按原摘要接续。顶层任务有待处置的已关闭子任务时，点出子任务和剩余范围，按 ship 指引处理。新增子任务用 `$subtask`。
   已显式启用 Phase Checkpoint 的任务按 [阶段恢复核查](references/phase-recovery.md) 核对当前阶段、有效签收、转向及最后全量验证要求；普通任务沿用原摘要。
3. 通过 `forge instance show skill <id> --json` 查看下一阶段有效的技能描述、正文和来源。私有技能覆写由实例自行维护，升级后可对照核心版本更新或移除。根目录只有显式登记为仓时才作为开发目标。

**输出与完成条件**为一份就绪摘要，说明目标仓与分支、已有改动、任务与下一步、阻断项或缺少的输入。已有明确任务即可接续，单独热身在报告后结束。
