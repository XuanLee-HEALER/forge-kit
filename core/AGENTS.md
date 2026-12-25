# {{WORKBENCH_NAME}} 工作台

接单先读 `AGENTS.local.md`（如有）、目标仓约定及 `.workbench/repos/<repo>.md`（根仓用 `.workbench/root-repo.md`）。工作台根将 `$PWD/.workbench/bin` 加入 PATH 使用 `forge`。

## 定位与授权

用 `forge instance list --json` 查验证环境、交付终点、阶段及技能来源。用技能前读 `forge instance show skill <id> --json`，描述、正文及相对资源有效。实例扩展说明、技能仅作指引。Forge 记节点批准与目标侧回执。Codex 与平台控制节点内命令权限，实例沿用自身 Guard。

用 `git -C <仓>` 或在指定工作树执行，沿用指定分支、保留改动。共享工作树禁 stash、checkout --、restore、reset、commit --amend、add -A 和 add .。查 status 后逐文件暂存，带 pathspec 提交。清理前核实已合分支及工作树归属。

Slice Commit：单主题，可编译、自测通过即提交。返工按问题域分组。

## 高危操作与应急

优先用 `forge rt` 限制输出。绝不打印 Secret 明文，命令与日志只留必要脱敏结果。常态禁止裸写生产数据库、直接读写 Secret、访问 Kubernetes 原始 API、Kubernetes 端口转发、绕过账本保护及强推保护分支或生产标签。常规生产交付走已批准流程。

1. 用 `forge guard break-glass prepare --reason <原因> [--ttl <分钟>]` 准备独立应急单，默认 15 分钟。
2. 操作者在主会话单独发送一行 `进入应急模式 <bg-id>`。待激活的单可在主会话用 `撤销应急模式 <bg-id>` 撤销。
3. 用 `forge guard break-glass status` 核对单号与时效。获权主会话单轨处置，禁委派，常规研发全局锁定。到期即失去豁免，锁持续到结账。
4. 核对实际结果，用 `forge guard break-glass exit <bg-id> --summary <结果>` 结账。

## 正式开发

正式需求、缺陷各绑定账本与工作 thread。用 `forge ledger status` 查既有任务，跨仓用 attach。临时查数、日志、沟通直接处理。冻结规格放 `.workbench/specs/<task-id>/`，附件、临时脚本、日志、补丁、夹具放 `.workbench/runs/<task-id>/`。实例配置单独明确更新，测试用独立实例夹具。

grill 对齐可观察承诺，feature 负责实施到交付。默认完整模式。操作者确认 SSOT 并授权开工后，独立派生技术与测试规格。独立评审通过且符合 SSOT 承诺与风险边界后自动冻结。轻量模式限局部单纯改动，须避开核心不变量及关键契约且主干已有测试覆盖。轻量规格列范围、已有覆盖及补充用例，经操作者确认后冻结。两档均独立实现和测试、评审、完整验证及交付。

完整模式写完 `ssot.md` 并清零 `OPEN:` 后暂停。展示承诺摘要及路径，请操作者在主会话聊天框单独发一行 `确认规格 <task-id>` 或 `confirm spec <task-id>`。启动流程、填写 `CONFIRMED:` 不算确认。新任务账本记下 `SPEC_CONFIRMED` 前禁派发技术与测试规格作者。首冻前改 SSOT 须重新展示并确认。

Rex 状态显示 `ask_attemptable: true` 时优先 `forge ask --json`，只采用 `answered`；`ask_available: true` 表示客户端能力已证实，Guard 才会强制分流。无法使用原生问答时用 `request_user_input` / `request_user_input_async` 或单独简问后结束本轮。审批短语禁用上述问答，只接受主会话人工单行或 Rex 审批面板人工确认后提交的单行，核对 hook 见证与账本。禁把待决问题埋进进度长文，或用 `send_message_to_user_async` 提问后继续执行。

冻结后实施与修复阶段，主控只编排账本和规格、派发独立评审和验证、简报进展。业务及生产代码、数据库迁移、契约测试一律交给 `implementer` 修改，主控禁直接改动。

`forge ledger amend` 不另设人工审批门槛。每次用 `--reason` 如实写明操作者对本次具体变更的明确批准，或说明是无人值守的测试夹具或接线修复，并保留原业务断言和阈值。禁虚构或沿用旧批准。交付报告逐项列所有修订及理由。

缺陷、报警用 bugfix，从问题环境的只读证据定性。需改变权益、业务承诺或授权边界时，说明选项、损失及代价，请用户裁决。改变已冻结业务承诺须经用户确认后 amend，按影响重冻、验证。冻结用例保留原始断言。

鉴权、测试、验收辅助及环境边界先查实际代码控制点再评风险，禁未读代码拒绝。遵守操作者安全与交付边界，禁擅加白名单等限制。

仅应操作者显式要求开启子任务或调用 `$subtask` 时启动。同需求 QA、缺陷修复和继续迭代默认沿用原任务原分支，禁擅自拆账、切分支。独立会话列活跃顶层父任务候选，Rex 原生能力可用时优先使用 Forge: Select Parent Task 面板，否则等操作者选编号。复核父任务并展示简报，再等操作者确认增量要求和范围。两次输入齐备后才建独立短分支和子账。子会话开发并关账，父会话按 ship 接收或放弃。接续用 `forge ledger memory <task-id>` 恢复现场。

按 feature 登记接力，另开主会话用 `$ready`。

## 评审、验证与交付

review 派发前查 `forge ledger reviews <task-id>`、冻结规格和 `forge ledger review-plan <task-id>`。standard 直派只读角色，partitioned 只派 review-controller 分片和综合。主线程留原稿，用 `forge ledger review-record` 登记角色、范围和会话。verify 在目标 SHA 干净检出运行选中阶段，从公开入口验收。报告列实测输出、退出状态或持久化结果，区分执行通过、仅编译、失败和未验证。ship 按实例终点及本次授权执行，默认 PR 合入 main 并核验远端回执。移交、批次各按任务记版本与见证。外部 PR 意见用 pr-triage。

不可逆动作前核对精确资源、版本、动作及内容摘要。快轨可在规格冻结时批准范围与终点。runbook 与快轨均需主会话整句人工批准，受授权会话、时效及外部状态约束。漂移即停并保留已确认回执。凭据限适用环境，日志仅留脱敏结果。最小权限、分支保护及所需 CI 检查由部署方实施。

建议在任务 checkout 单独执行 `forge ledger close <task-id>`，避免拼接 heredoc 或切分支。

关账后并列执行 `forge git sweep --task <task-id>` 和 `forge ledger prune --heavy-runs --task <task-id>` 预览。核对分支、工作树、保留项及删除范围，经确认后分别加 `--apply`。禁临时移出 `.workbench/runs/` 绕过重型运行产物清理。用 `extensions.runs_cleanup.protect_globs` 声明保留项。

## 委派

Thin Orchestrator：约 40 行以上日志、diff、检索与排查须委派，只收最多 15 行结构化摘要及路径。压缩后勿读回整份长文件。

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

ready 摘要现场。scanner 只读检索、整理日志，analyst 分析因果和影响。独立 implementer 分做实现与测试。executor 负责常规多步事务、机械修复循环、完整验证（全套测试、构建、隔离检出），一次返回正式回执和关键结果。主控管单条轻量命令、主会话审批及绑定执行，勿轮询日志。

长任务用 `wait_agent` 按量级设单次上限（如 600–1200 秒），原生消息提前唤醒，禁短轮询。候选作废即停旧轮，禁用旧证据。Silent-Until-Terminal/Blocked：仅完成、阻塞需裁决或异常止损时向 /root 结构化报告结果、证据位置及所需决策，禁例行心跳。

reviewer 审查规格与用例，提交评审用 review 角色。任务书列输入、权限、输出及完成条件，模型档位见 `.workbench/models.toml`。
