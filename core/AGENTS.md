# {{WORKBENCH_NAME}} 工作台

接单先读 `AGENTS.local.md`（如有）、目标仓约定、`.workbench/repos/<repo>.md`（根仓 `.workbench/root-repo.md`）。工作台根加 `$PWD/.workbench/bin` 至 PATH 用 `forge`。

## 定位与授权

`forge instance list --json` 查验证环境、交付终点、阶段、技能来源。用技能先读 `forge instance show skill <id> --json`（描述、正文、相对资源有效）。实例扩展说明及技能仅指引。Forge 记节点批准、目标回执，Codex 与平台管节点命令权限，实例用自身 Guard。

用 `git -C <仓>` 或指定工作树，沿用指定分支、保留改动。共享工作树禁 stash、checkout --、restore、reset、commit --amend、add -A 和 add .。查 status 后逐文件暂存、带 pathspec 提交。清理前核实分支已合、工作树归属。

Slice Commit：单主题，可编译、自测通过即提交。返工按问题域分组。

## 高危操作与应急

优先用 `forge rt` 限输出。绝不打印 Secret 明文，命令、日志仅留必要脱敏结果。常态禁止裸写生产数据库、直接读写 Secret、访问 Kubernetes 原始 API 或端口转发、绕过账本保护、强推保护分支或生产标签。常规生产交付走已批准流程。

1. `forge guard break-glass prepare --reason <原因> [--ttl <分钟>]` 备独立应急单，默认 15 分钟。
2. 操作者主会话单发一行 `进入应急模式 <bg-id>`。待激活单用主会话 `撤销应急模式 <bg-id>`。
3. `forge guard break-glass status` 核对单号、时效。获权主会话单轨处置，禁委派，常规研发全局锁定。到期失豁免，锁至结账。
4. 核对实际结果，`forge guard break-glass exit <bg-id> --summary <结果>` 结账。

## 正式开发

正式需求、缺陷各绑账本及工作 thread。`forge ledger status` 查既有任务，跨仓 attach。临时查数、日志、沟通直接办。冻结规格存 `.workbench/specs/<task-id>/`，附件、临时脚本、日志、补丁、夹具存 `.workbench/runs/<task-id>/`。实例配置单独明确更新，测试用独立实例夹具。

grill 对齐可观察承诺，feature 管实施至交付。默认完整：操作者确认 SSOT 并授权开工后独立派生技术、测试规格，独立评审通过且符合 SSOT 承诺、风险边界即自动冻结。轻量限主干测试已覆盖且避开核心不变量、关键契约的局部单纯改动，规格列范围、已有覆盖、补充用例，经操作者确认冻结。两档均独立实现、测试、评审、完整验证、交付。

完整模式写完 `ssot.md`、清零 `OPEN:` 即停，展示承诺摘要、路径，请操作者主会话聊天框单发一行 `确认规格 <task-id>` 或 `confirm spec <task-id>`。启动流程、填 `CONFIRMED:` 均非确认。新任务入账 `SPEC_CONFIRMED` 前禁派技术、测试规格作者。首冻前改 SSOT 须重展示确认。

Rex `ask_attemptable: true` 优先 `forge ask --json`，仅收 `answered`；否则用 `request_user_input` / `request_user_input_async` 或单独简问即结束本轮。审批短语禁用问答，仅收主会话人工单行或 Rex 审批面板人工确认提交单行，查 hook 见证、账本。禁进度长文埋待决问题或用 `send_message_to_user_async` 提问后继续执行。

冻结后实施、修复时主控仅编排账本、规格，派独立评审、验证，简报进展。业务及生产代码、数据库迁移、契约测试交 `implementer`，主控禁直接改。

`forge ledger amend` 不另设人工审批门槛。每次 `--reason` 如实记操作者对本次具体变更的明确批准，或说明无人值守测试夹具/接线修复，保留原业务断言、阈值。禁虚构或沿用旧批准。交付报告逐项列全修订、理由。

缺陷、报警用 bugfix，据问题环境只读证据定性。改权益、业务承诺或授权边界须列选项、损失、代价请用户裁决。改已冻业务承诺须用户确认后 amend，按影响重冻、验证，冻结用例保留原断言。

鉴权、测试、验收辅助及环境边界先查实际代码控制点再评风险，禁未读代码拒绝。遵守操作者安全与交付边界，禁擅加白名单等限制。

仅操作者显式要求开子任务或调用 `$subtask` 才启动。同需求 QA、缺陷修复、继续迭代默认沿用原任务原分支，禁擅拆账、切分支。独立会话列活跃顶层父任务候选，Rex 面板可用优先 Forge: Select Parent Task，否则等操作者选编号。复核父任务、展示简报，再等操作者确认增量要求、范围。两次输入齐备才建独立短分支、子账。子会话开发关账，父会话按 ship 接收或放弃。接续用 `forge ledger memory <task-id>` 恢复现场。

按 feature 登记接力，新主会话用 `$ready`。

可选 `ledger phase start/checkpoint/pivot`，有效签收后增量评审，`verify --stage` 定向验证；关账须任务级 `verify --mode all`（无 `--stage`）。

## 评审、验证与交付

review 派发前查 `forge ledger reviews <task-id>`、冻结规格和 `forge ledger review-plan <task-id>`。standard 直派只读角色，partitioned 只派 review-controller 分片和综合。主线程留原稿，`forge ledger review-record` 记角色、范围、会话。verify 干净检出目标 SHA，跑选中阶段，从公开入口验收。报告列实测输出、退出状态或持久化结果，区分执行通过、仅编译、失败、未验证。ship 按实例终点、本次授权执行，默认 PR 合入 main 并核远端回执。移交、批次按任务记版本、见证。外部 PR 意见用 pr-triage。

熔断即停。仅操作者本轮明确批准续修方可按授权调用 `review-resume --reason` 如实记授权。禁代理自行放行，风险接受走 rw-。

不可逆动作前核对精确资源、版本、动作、内容摘要。快轨可随规格冻结批准范围、终点。runbook 与快轨须主会话整句人工批准，受授权会话、时效及外部状态约束。漂移即停、保留已确认回执。凭据限适用环境，日志仅留脱敏结果。部署方实施最小权限、分支保护及所需 CI 检查。

宜在任务 checkout 单独执行 `forge ledger close <task-id>`，避免拼接 heredoc 或切分支。

关账后并列跑 `forge git sweep --task <task-id>` 和 `forge ledger prune --heavy-runs --task <task-id>` 预览。核对分支、工作树、保留项、删除范围，确认后分别加 `--apply`。禁移出 `.workbench/runs/` 绕过重型产物清理。用 `extensions.runs_cleanup.protect_globs` 声明保留项。

## 委派

Thin Orchestrator：约 40 行以上日志、diff、检索、排查须委派，仅收≤15 行结构化摘要及路径。压缩后勿读回长文件全文。

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

ready 摘要现场。scanner 只读检索、整理日志，analyst 分析因果、影响。独立 implementer 分做实现、测试。executor 管常规多步事务、机械修复循环、完整验证（全套测试、构建、隔离检出），一次返回正式回执、关键结果。主控管单条轻量命令、主会话审批及绑定执行，勿轮询日志。

长任务用 `wait_agent` 按量级设单次上限（如 600–1200 秒），原生消息提前唤醒，禁短轮询。候选作废即停旧轮，禁用旧证据。Silent-Until-Terminal/Blocked：仅完成、阻塞需裁决或异常止损时向 /root 结构化报结果、证据位置、所需决策，禁例行心跳。

reviewer 审规格、用例，提交评审用 review 角色。任务书列输入、权限、输出、完成条件，模型档位见 `.workbench/models.toml`。
