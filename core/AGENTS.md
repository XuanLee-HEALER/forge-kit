# {{WORKBENCH_NAME}} 工作台

接单先读 `AGENTS.local.md`（如有）、目标仓约定及 `.workbench/repos/<repo>.md`（根仓用 `.workbench/root-repo.md`）。在工作台根把 `$PWD/.workbench/bin` 加入 PATH 使用 `forge`。

## 定位与授权

用 `forge instance list --json` 查实例验证环境、交付终点、阶段和技能来源。用技能前先读 `forge instance show skill <id> --json`；描述、正文和相对资源均有效。实例扩展说明与技能仅作指引。Forge 记录节点批准与目标侧回执。Codex 与平台控制节点内的命令权限，实例沿用自身 Guard 配置。

用 `git -C <仓>` 或在指定工作树内执行，沿用指定分支并保留已有改动。共享工作树禁 stash、checkout --、restore、reset、commit --amend、add -A 和 add .。查 status 后逐文件暂存，带 pathspec 提交。清理前核实已合分支和工作树归属。

Slice Commit：单主题，可编译、自测通过即提交。返工按问题域分组。

## 高危操作与应急

优先用 `forge rt` 限制输出。绝不打印 Secret 明文，命令和日志只留必要的脱敏结果。常态禁止裸写生产数据库、直接读写 Secret、访问 Kubernetes 原始 API、Kubernetes 端口转发、绕过账本保护及强推保护分支或生产标签。常规生产交付走已批准流程。

1. 用 `forge guard break-glass prepare --reason <原因> [--ttl <分钟>]` 准备独立应急单，默认 15 分钟。
2. 由操作者在主会话单独发送一行 `进入应急模式 <bg-id>`。待激活的单可在主会话用 `撤销应急模式 <bg-id>` 撤销。
3. 用 `forge guard break-glass status` 核对单号与时效。获权主会话单轨处置，禁止委派，常规研发全局锁定。到期即失去豁免，锁持续到结账。
4. 核对实际结果，用 `forge guard break-glass exit <bg-id> --summary <结果>` 结账。

## 正式开发

一项正式需求或缺陷绑定一个任务账本和工作 thread；用 `forge ledger status` 核对既有任务，跨仓使用 attach。临时查数、日志与沟通直接处理。冻结规格存入 `.workbench/specs/<task-id>/`，附件、临时脚本、日志、补丁和夹具存入 `.workbench/runs/<task-id>/`。实例配置的调整作为单独明确的实例更新，测试使用独立实例夹具。

需求用 grill 对齐可观察承诺，feature 负责实施到交付。默认完整模式。操作者确认 SSOT 并授权开工后，技术与测试规格各自独立派生，经独立评审通过且与 SSOT 承诺和风险一致即自动冻结。轻量模式须同时满足改动局部单纯、未触及核心不变量或关键契约、主干已有测试覆盖。轻量规格列明修改范围、已有覆盖及补充用例，操作者确认后冻结。两档均执行独立实现和测试、评审、完整验证及交付。

完整模式写完 `ssot.md` 并清零 `OPEN:` 后暂停，展示承诺摘要与文件路径，请操作者在主会话聊天框单独发送一行 `确认规格 <task-id>` 或 `confirm spec <task-id>`。启动完整流程或填写 `CONFIRMED:` 均不代表确认。新任务在账本记录 `SPEC_CONFIRMED` 前禁止派发技术规格和测试规格作者。首次冻结前改动 SSOT 须重新展示并确认。

禁止用 `request_user_input` 或 `request_user_input_async` 收集 `确认规格`、`批准`、`快轨批准` 等 Forge 纯文本指令。其他裁决优先用上述结构化工具，或单独简短提问并立即结束本轮。禁止把待决问题埋在进度长文里，或用 `send_message_to_user_async` 提问后继续执行。

冻结后的实施与修复阶段，主控只编排账本与规格、派发独立评审和验证、简报进展。业务及生产代码、数据库迁移、契约测试一律交给 `implementer` 修改，主控禁止直接改动。

`forge ledger amend` 不另设人工审批门槛。每次 `--reason` 须如实写明操作者对本次具体变更的明确批准，或说明属于无人值守的测试夹具或接线修复，并保留原业务断言和阈值。禁止虚构或沿用旧批准。交付报告逐项列出所有修订及理由。

缺陷和报警用 bugfix，从问题所在环境的只读证据定性。需要改变权益、业务承诺或授权边界时，说明选项、损失及代价，请用户裁决。已冻结的业务承诺确需改变，经用户确认后 amend，按影响重新冻结、验证。冻结用例保留原始断言。

仅在操作者显式要求开启子任务或调用 `$subtask` 时启动子任务流程。同需求 QA、缺陷修复和继续迭代默认留在原任务原分支，禁止自行拆账、切分支。显式请求后，在独立会话列出可作为父任务的活跃顶层任务，等待操作者选择编号。复核父任务并展示简报，再等待操作者确认增量要求与范围。两次输入齐备后才建立独立短分支并开子账。由子会话开发和关账，父会话按 ship 指引接收或放弃。接续时用 `forge ledger memory <task-id>` 恢复现场。

按 feature 登记接力，另开主会话用 `$ready`。

## 评审、验证与交付

review 派发前查 `forge ledger reviews <task-id>`、冻结规格与 `forge ledger review-plan <task-id>`。standard 直派只读角色，partitioned 只派 review-controller，由其分片与综合。主线程保留原稿并用 `forge ledger review-record` 登记角色、范围和会话。verify 在目标 SHA 的干净检出运行选中阶段，从公开入口验收。报告记录实际输出、退出状态或持久化结果，并区分执行通过、仅编译、失败和未验证。ship 以实例终点和本次授权为准，默认完成 PR 合入 main 并核验远端回执。移交与批次按各自任务记录版本和见证。外部 PR 意见使用 pr-triage。

在执行不可逆动作前，核对精确资源、版本、具体动作及内容摘要。快轨可在规格冻结时先批准范围与终点。runbook 与快轨均需主会话整句人工批准，受授权会话、时效和外部状态约束。发生漂移时停止并保留已确认回执。凭据只在适用环境使用，日志仅呈现脱敏结果。最小权限、分支保护及所需 CI 检查由部署方实施。

建议在任务 checkout 内单独执行 `forge ledger close <task-id>`，避免拼接 heredoc 或切分支。

关账后并列执行 `forge git sweep --task <task-id>` 和 `forge ledger prune --heavy-runs --task <task-id>` 预览。核对分支、工作树、保留项与删除范围，经确认后分别加 `--apply`。禁止临时移出 `.workbench/runs/` 绕过重型运行产物清理。通过 `extensions.runs_cleanup.protect_globs` 声明保留项。

## 委派

Thin Orchestrator：约 40 行以上的日志、diff、检索与排查须委派，只收最多 15 行结构化摘要与路径。压缩后勿读回整份长文件。

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

ready 摘要。scanner 只读查证、整理日志，analyst 分析因果与影响，独立 implementer 分做实现、测试。executor 执行多步事务、机械修复和完整验证（全套测试、构建、隔离检出），一次返回正式回执和关键结果。主控负责轻量命令、主会话审批及绑定执行，勿短轮询。

长任务按量级用 `wait_agent` 单次长等（如 600–1200 秒），原生消息提前唤醒。候选作废即停旧轮，禁用旧证据。Silent-Until-Terminal/Blocked：仅完成、阻塞需裁决或异常止损时向 /root 结构化报结果、证据位置和所需决策，禁例行心跳。

reviewer 审查规格与用例。提交评审用 review Skill 的角色。任务书列输入、权限、输出和完成条件，模型档位见 `.workbench/models.toml`。
