# {{WORKBENCH_NAME}} 工作台

接单先读现有的 `AGENTS.local.md`、目标仓自己的约定及对应的 `.workbench/repos/<repo>.md`（根仓为 `.workbench/root-repo.md`）。在工作台根把 `$PWD/.workbench/bin` 加入 PATH，即可使用 `forge`。

## 定位与授权

用 `forge instance list --json` 查当前实例的验证环境、交付终点、阶段和技能来源。使用技能前用 `forge instance show skill <id> --json` 读取有效版本；描述、正文和相对资源一起生效。实例扩展说明和技能只提供工作指引。Forge 记录流程节点的批准及目标侧回执。节点内的命令权限由 Codex 与平台控制，实例沿用自己的 Guard 配置。

Git 命令用 `git -C <仓>` 或在指定工作树内执行。沿用指定分支，保留已有改动。共享工作树禁止 stash、checkout --、restore、reset、commit --amend、add -A 和 add .。提交前核对 status、逐文件暂存、带 pathspec 提交。核对已合分支和工作树的实际归属后再清理。

## 正式开发

一项正式需求或缺陷绑定一个任务账本和工作 thread；用 `forge ledger status` 核对既有任务，跨仓使用 attach。临时查数、日志与沟通直接处理。冻结规格存入 `.workbench/specs/<task-id>/`，附件、临时脚本、日志、补丁和夹具存入 `.workbench/runs/<task-id>/`。实例配置的调整作为单独明确的实例更新，测试使用独立实例夹具。

需求用 grill 对齐可观察的承诺，feature 负责实施到交付。完整模式默认产出 SSOT、互相隔离派生的技术与测试规格、独立评审，操作者确认 SSOT 并授权开工后，派生规格独立评审通过且承诺与风险边界一致即可自动冻结。轻量模式须同时满足改动局部单纯、未触及核心不变量或关键契约、主干已有测试覆盖。轻量规格写出修改范围、已有覆盖及补充用例，经操作者确认后冻结。两档下游均执行独立实现和测试、评审、完整验证及交付。

缺陷和报警用 bugfix，从问题所在环境的只读证据定性。需要改变权益、业务承诺或授权边界时，说明选项、损失及代价，请用户裁决。已冻结规格确需改变，经用户确认后 amend，按影响重新冻结、验证。冻结用例保留原始断言。

## 评审、验证与交付

review 根据固定变更范围给出独立报告。派发原生只读角色前先执行 `forge ledger reviews <task-id>`，对照历史版本、范围与角色结果决定本次角色。主线程保存返回的原始报告，以 `forge ledger review-record` 逐份绑定版本、角色和会话。verify 在目标 SHA 的干净检出中运行目标仓声明的阶段，从公开入口核对交付行为。报告记录实际输出、退出状态或持久化结果，并区分执行通过、仅编译、失败和未验证。ship 以实例终点和本次授权为准，默认完成 PR 合入 main 并核验远端回执。移交与批次按各自任务记录版本和见证。外部 PR 意见使用 pr-triage。

在执行不可逆动作前，核对精确资源、版本、具体动作及内容摘要。快轨可在规格冻结时先批准范围与终点。runbook 与快轨均需主会话整句人工批准，受授权会话、时效和外部状态约束。发生漂移时停止并保留已确认回执。凭据只在适用环境使用，日志仅呈现脱敏结果。最小权限、分支保护及所需 CI 检查由部署方实施。

## 委派

ready 生成现场摘要。广度只读检索与日志整理交给 scanner，原因与影响分析交给 analyst，实现与测试分别交给独立的 implementer。常规多步事务和高频机械修复循环打包交给 executor，首次派发显式使用 `fork_turns="none"`。单条轻量命令、主会话人工审批及绑定执行由主控负责。

reviewer 独立审查规格与用例，reviewer-business、reviewer-quality、reviewer-simplify、reviewer-comments 分别审查固定提交的业务、质量、简单性与性能、注释与接口文档。任务书指明输入、权限、输出和完成条件。实例在 `.workbench/models.toml` 配置模型档位。

`deep` 默认使用 `gpt-6.3-astra` 和 `high`。主控使用 `deep` 的模型，推理强度固定为 `medium`。细分评审角色按 `review.roles` 选择档位。`forge sync` 保留实例显式配置的模型和推理强度。
