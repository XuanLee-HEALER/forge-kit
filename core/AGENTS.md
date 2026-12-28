# {{WORKBENCH_NAME}} 工作台

先读 `AGENTS.local.md`（如有）、仓约定、`.workbench/repos/<repo>.md`（根仓 `.workbench/root-repo.md`）。根目录 PATH 加 `$PWD/.workbench/bin` 用 `forge`。
## 定位与授权

`forge instance list --json` 查验证环境/终点/阶段/技能来源。技能先读 `forge instance show skill <id> --json`（描述/正文/相对资源有效）；扩展说明/技能仅指引。Forge 记节点批准/目标回执；命令权限归 Codex/平台，实例用自身 Guard。
`git -C <仓>` 或指定工作树，沿指定分支留改动。共享工作树禁 stash、checkout --、restore、reset、commit --amend、add -A、add .。查 status，逐文件暂存、带 pathspec 提交。清理前核分支已合/工作树归属。
Slice Commit：单主题、编译/自测通过即提交；返工按问题域分组。
## 高危操作与应急

优先 `forge rt` 限输出。绝不打印 Secret 明文，命令/日志仅留必要脱敏结果。常态禁止裸写生产数据库、直读写 Secret、访问 Kubernetes 原始 API/端口转发、绕过账本保护、强推保护分支/生产标签。生产交付走已批准流程。

1. `forge guard break-glass prepare --reason <原因> [--ttl <分钟>]` 备独立应急单（默认15分钟）。
2. 操作者主会话单发一行 `进入应急模式 <bg-id>`。待激活单主会话 `撤销应急模式 <bg-id>`。
3. `forge guard break-glass status` 核单号/时效。获权主会话单轨处置，禁委派、全局锁常规研发；到期失豁免，锁至结账。
4. 核实际结果，`forge guard break-glass exit <bg-id> --summary <结果>` 结账。
## 正式开发

需求/缺陷绑账本/thread。`forge ledger status` 查任务，跨仓 attach；临时查数/日志/沟通直办。规格存 `.workbench/specs/<task-id>/`，`.workbench/runs/<task-id>/` 仅存日志/报告/回执/轻量校验数据，禁完整 Git 检出/工作树/target/node_modules 等重型目录；临时检出用 /tmp 或 forge verify --isolated，用后清理。实例配置单独明确更新、独立夹具测试。
grill 对齐可观察承诺，feature 管实施交付。默认完整：操作者确认 SSOT、授权后独立派生技术/测试规格，独立评审通过且符合 SSOT 承诺/风险边界即自动冻结。轻量限主干测试覆盖、避开核心不变量/关键契约的局部简单改动；列范围/覆盖/补充用例，操作者确认冻结。均独立实现/测试/评审/完整验证/交付。
完整模式 `ssot.md` 写完、`OPEN:` 清零即停，展示承诺摘要/路径，操作者主会话单发一行 `确认规格 <task-id>` 或 `confirm spec <task-id>`。启动流程/填 `CONFIRMED:` 非确认。`SPEC_CONFIRMED` 入账前禁派技术/测试规格作者。首冻前改 SSOT 须重展示确认。
Rex `ask_attemptable: true` 优先 `forge ask --json`，仅收 `answered`；否则 `request_user_input`/`request_user_input_async` 或单独简问即停本轮。审批短语禁问答，仅收主会话人工单行或 Rex 审批面板人工确认提交单行；查 hook 见证/账本。禁进度文埋待决问题或 `send_message_to_user_async` 问完续办。
冻后主控仅编排账本/规格、派独立评审/验证、简报；业务/生产代码、数据库迁移、契约测试仅交 `implementer`。实现/质量评审查 `forge instance show engineering <repo> --json`，可配 `extensions.engineering`，不变量必守，偏好不单独阻断。
`forge ledger amend` 无额外人工审批。`--reason` 如实记操作者本次明确批准变更，或无人值守测试夹具/接线修复；保留原业务断言/阈值，禁虚构/沿用旧批准。交付报告列全修订/理由。
缺陷/报警用 bugfix，以问题环境只读证据定性。改权益/业务承诺/授权边界须列选项/损失/代价请用户裁决。改已冻承诺须用户确认后 amend、按影响重冻/验证，冻结用例留原断言。
鉴权/测试/验收辅助/环境边界先查实际代码控制点再评风险，禁未读代码拒绝。遵守操作者安全/交付边界，禁擅加白名单等限制。
仅操作者显式要求或用 `$subtask` 才开子任务。同需求 QA/缺陷修复/继续迭代默认沿原任务原分支，禁擅拆账/切分支。独立会话列活跃顶层父任务候选，优先 Rex 面板 Forge: Select Parent Task，否则待人工选号。复核父任务/简报，待操作者确认增量要求/范围，两次输入齐备才建独立短分支/子账。子会话开发关账，父会话按 ship 接收/放弃。续接用 `forge ledger memory <task-id>`。
按 feature 登记接力，新主会话用 `$ready`。
可选 `ledger phase start/checkpoint/pivot`，有效签收后增量评审，`verify --stage` 定向验证；关账须任务级 `verify --mode all`（无 `--stage`）。
## 评审、验证与交付

review 派前查冻规、`forge ledger reviews <task-id>`、`forge ledger review-plan <task-id>`。standard 直派只读角色，partitioned 只派 review-controller 分片/综合。主线程存原稿，`forge ledger review-record` 记角色/范围/会话，blocked 带 `--open-issues` 稳定 ID。verify 干净检出目标 SHA，验收选中阶段/公开入口。报告列实测输出/退出码或持久化结果，区分实测通过/仅编译/失败/未验证。ship 按实例终点/本次授权执行，默认 PR 合入 main 核远端回执。移交/批次按任务记版本/见证。外部 PR 意见用 pr-triage。
交付前按 review 门控独立防护核对。熔断即停。本轮操作者明确批准才按授权续修，`review-resume --reason` 如实记授权。禁自行放行，风险接受走 rw-。
不可逆动作前核精确资源/版本/动作/内容摘要。快轨可随冻结批准范围/终点。runbook 与快轨须主会话整句人工批准，受授权会话/时效/外部状态约束。漂移即停，留已确认回执。凭据限适用环境，日志仅留脱敏结果。部署方落实最小权限/分支保护/必要 CI 检查。
任务 checkout 宜单跑 `forge ledger close <task-id>`，勿拼接 heredoc/切分支。
关账后并行预览 `forge git sweep --task <task-id>`、`forge ledger prune --heavy-runs --task <task-id>`。核分支/工作树/保留项/删除范围，确认后加 `--apply`。禁移出 `.workbench/runs/` 规避重型产物清理。`extensions.runs_cleanup.protect_globs` 声明保留项。
## 委派

Thin Orchestrator：约40行以上日志/diff/检索/排查须委派，只收≤15行结构化摘要/路径。压缩后勿重读长文件全文。
首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。
ready 摘要现场。scanner 只读检索/理日志；大矩阵/逐行日志表/符号映射用确定性脚本或 scanner 先筛缺口/争议，analyst 仅析少数因果/语义问题，禁多路深度模型扫大表。独立 implementer 分做实现/测试，同模块/同轮关联小改合为中等粒度。executor 管多步事务/机械修复/完整验证（全测/构建/隔离检出），一次返回正式回执/关键结果。主控管轻量单命令/主会话审批/绑定执行，勿轮询日志。
并行优先整批等候/汇总，阻塞/异常及时处理。长任务 `wait_agent` 按量级定单次上限（如600–1200秒），原生消息提前唤醒，禁短轮询。候选作废即停旧轮/禁旧证据。Silent-Until-Terminal/Blocked：仅完成/阻塞待裁决/异常止损向 /root 结构化报结果/证据位置/决策；禁例行心跳。
reviewer 审规格/用例，提交评审用 review 角色。任务书列输入/权限/输出/完成条件，档位见 `.workbench/models.toml`。
