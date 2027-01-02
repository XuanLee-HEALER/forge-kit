---
name: verify
description: 按目标仓声明的阶段验证待交付版本，记录执行环境、实际证据及夹具清理结果。
---

# 验证待交付版本

请操作者在主会话聊天框单独发送一行纯文本审批指令。禁止使用 `request_user_input` 或 `request_user_input_async` 收集 Forge 审批短语。发起基线豁免审批前，确认所有改动已提交，工作树干净。

**输入**为任务、目标仓和 SHA、验收标准、冻结用例及有效实例配置。

主会话（Root）在派发前查 `forge ledger readiness <task-id> --json`，结合 `verification_hints` 和项目实际情况，决定验证档位、具体命令、环境和夹具。提示是只读建议，匹配当前候选的完整通过回执后静默。全套测试、构建或隔离检出等耗时的完整 `forge verify` 交给 executor，首次派发显式使用 `fork_turns="none"`。executor 按主会话指定步骤运行至结束，一次返回正式回执和关键结果，失败按实际阶段、退出状态和脱敏日志交回主会话。安装依赖、切换环境、变更验证档位、改配置或放宽检查由主会话裁决。主会话避免反复轮询日志。

预计超过两分钟的压测、全量端到端、隔离验收等命令在后台运行，stdout 和 stderr 重定向到任务运行目录的日志。执行者等待命令结束后核对实际退出码，按完成、阻塞需裁决或异常止损一次回报。

验证阶段达到 `timeout_ms` 且日志显示 0 项业务失败时立即止损。即使接近完成也不得记为通过，禁止以相同条件和上限重试。报告已跑文件数、耗时分布、实际耗时、超时配置及脱敏证据，缺数据标为未知。主控请操作者裁决调大实例 `timeout_ms` 或排查环境、拆分测试。主控和执行者均不得自行调参或改实例。

主控对已知长任务按量级给 `wait_agent` 单次充足上限（如 600–1200 秒），由原生消息事件提前唤醒，避免 60–120 秒短轮询。新决策或评审打回使验收或压测作废时，停止旧轮。旧证据禁用于新候选，新提交后重新核对评审范围。

1. 用 `forge instance list --json` 查阶段、环境和准备动作，用 `forge doctor . --json` 定位配置问题。已有全局设置可由各仓逐字段继承。依赖旧隐式阶段、旧隔离自动安装或新登记的仓，用 `$apply` 整理项目命令。在 `.workbench/workbench.yaml` 定义准备动作、验证动作和阶段，再设置全局或仓级 `extensions.verification` 的 `prepare` 和 `stages`。仓级 `prepare` 列表整组替换，`[]` 清空。
2. 默认 `worktree` 在干净的任务检出中执行，沿用本机 HOME、工具链和现成依赖，跳过准备动作。全局或仓级可配置 `environment: isolated`，也可在本次命令加 `--isolated`，以固定 SHA 重建临时检出并使用独立 HOME。隔离检出按顺序执行 `purpose: prepare` 的动作，各类锁文件对应的准备命令都由项目声明，列表为空时直接验证。
   Live Contract First：依据冻结技术规格的授权内只读真机探测证据及测试规格的非交互真机门禁，安排涉及外部 CLI、Daemon、OS、数据库或外部 API 协议的实际验证阶段，核实真实入口、参数与输出或载荷结构。无法探测或实测时说明缺口、原因及待核实契约；关键缺证按 incomplete 处置，Mock 或编译结果不得充作真机通过证明。
3. 用 `forge instance show stage <id> --json` 核对动作与来源。开发和修补期按最小影响范围做定向或受影响自测。独立评审收敛、至少主要阻断清零且候选 SHA 稳定后，才启动重型完整 `forge verify`。交付前在最终候选 SHA 直接执行一次任务级 `forge verify --task "$TASK" --repo "$REPO" --mode all`（省略 `--stage`），按仓级基线与候选差异选择阶段并生成正式回执，禁止在其外对同一稳定 SHA 重复全量单测。换到新候选 SHA 时会自动中止同任务同仓仍在运行的旧验证。同 SHA 并发默认拒绝，需要替换时加 `--replace`。必要时传 `--cwd "$CHECKOUT"` 选择检出。核对本轮按序实跑、跨提交继承和跳过的阶段及各自数量、实际退出状态和阻断原因。同一候选与条件的成功回执可复用，复用时返回 `reused` 和原序号。同一候选或增量小修复验（含 `bw-` 获批后、单阶段修复后）默认执行 `forge verify --task "$TASK" --repo "$REPO" --mode all`，按标准规则复用。仅操作者明确要求禁复用重跑或排查缓存失效缺陷时可传 `--no-reuse`。历史回执保留，环境、阶段或策略摘要变化时重验。开发中可用 `forge instance run <id>` 调试单个阶段，或用 `forge verify --task "$TASK" --kind <kind> -- <command>` 检查定向结果；交付采用完整回执。
   用 `when_globs` 和 `exclude_globs` 按逐路径因果影响拆分阶段：任一包含且未排除路径即触发；声明的 `inputs` 变化优先，`depends_on` 与准备输入传播影响。无过滤阶段视为全局依赖。任务级验证选择仍覆盖整个任务基线至候选的差异，`always: true` 阶段在每个新候选实跑，定向 `--stage` 只选择请求阶段及其传递依赖。非必跑阶段可跨提交继承同任务、同冻结轮次的最新合法实跑通过回执，前提是同计划且自身及传递上游的路径、动作/准备 `inputs`、策略、执行输入及夹具证据均有效且不受影响。核对 `reused_from_sha` 和 `reused_from_seq` 指向原始实跑；失败或证明不足时重新执行。
   除强制检查，因果输入改变或缺有效通过才实跑：Tier 0 仅文档/配置按真实影响，Tier 1 产品代码零差异且仅测试/夹具/验证辅助变更，轻量质量审防断言弱化，验证受影响部分并继承有证产品阶段；Tier 2 产品代码变更，审验受影响契约。
   `--profile <name>` 选命名计划，复用和门槛按计划独立。最终默认全量及 `required_profiles` 各计划的任务级全量均需通过。可重复 `--narrow-stage <stageId=reason>` 缩减非 always 选中阶段，理由指向证据；缩减独立记账，仅可信同轮原始实跑与因果证明可计入全量，理由本身无资格。核对实跑、继承、缩减及跳过。
4. 阶段的 `cwd: "."` 指向目标检出根；目标仓名或仓内目录映射到该检出内。实例私有适配器可用 `cwd: .workbench/actions`，通过 `FORGE_VERIFY_CHECKOUT`、`FORGE_VERIFY_SHA` 与 `FORGE_VERIFY_ENVIRONMENT` 获取目标。从公开入口核对结果，例如断言 CLI 的退出码、输出及账本记录。核对真机门禁的实测输出、退出/响应状态和当前候选的脱敏证据位置。
5. 复核结果与脱敏日志，清理本次创建的服务和夹具。Forge 清理自己的临时检出和夹具副本。若项目改动任务工作树，处理变更后重跑。

独立于 `forge verify` 的手工终验，包括全量端到端、压测和人工走查，必须使用 `forge ledger record --kind manual --status pass|fail`（语法概览）按实际结果登记。该回执进入 `verify` 归因和未解决失败门禁。禁用 `note` 替代。

`pass|fail` 表示二选一。先将 `TASK` 设为任务 ID，`REPO` 和 `BRANCH` 设为任务已挂载的仓库名和分支，`HEAD` 设为实际验收的完整提交 SHA，`SUMMARY` 设为非空的实际结果摘要。验收通过时执行以下命令。验收失败时将 `--status pass` 改为 `--status fail`，在摘要中记录实际失败项和观测结果。

```sh
forge ledger record "$TASK" --kind manual --status pass --summary "$SUMMARY" \
  --repo "$REPO" --branch "$BRANCH" --sha "$HEAD"
```

仅在合并主干、最终交付或关账前申请 `bw-`。FAT 中间部署验收和仅提未合并 PR 阶段按实例授权继续采集实际验证结果，照实登记通过或失败，留待最终门禁核对。

环境验收可用 `extensions.verification.required_evidence` 配置，仓级 `repos.<repo>.required_evidence` 整体覆盖全局列表。用 `forge ledger readiness "$TASK" --repo "$REPO"` 核对当前 HEAD，按输出命令登记实际结果。人工豁免用 `forge ledger waiver create --task "$TASK" --repo "$REPO" --evidence <kind> --sha "$HEAD" --reason <理由>` 登记，操作者在主会话单独发送 `批准 <bw-id>`。

共享环境推进或集成前，优先执行 `forge git drift --ours <rev> --target <rev> --base <rev> --json`，也可用 `--task` 提供基线及 `--repo`、`--profile` 选择上下文；分叉集成使用 `--mode integrate`。benign_drift 保留现有证据和活跃夹具，并继续遵循原证据有效性条件；overlap_needs_scoping 仅对 `overlap_files` 做轻量语义判断并透明落账；conflict_reverify 保守重验 `affected_stages` 涉及范围；not_ancestor 或命令失败禁止直接放行。无关文件的跨文件语义影响由对方负责。

同冻结轮内已有合格实测、目标增量通过独立评审时，可显式递进相应验证证据：

```sh
forge ledger advance "$TASK" --repo "$REPO" --branch "$BRANCH" \
  --from "$SOURCE_HEAD" --to "$HEAD" --kind verify --reason "$REASON"
```

证据类别包括完整验证、手工与环境验收，以及实例 `required_evidence` 中有合格来源和精确版本绑定的验证证据。用 `forge ledger advance --help` 核对 `--kind` 的取值。独立评审、批准、部署和交付沿用各自入口。写入成功时 `--json` 返回 `valid: true`、`accepted: false`。核对 readiness 逐笔披露的原始回执、差异和有效性，实际填补缺口的证明会标为 `accepted: true`。命中 `non_advanceable_globs` 或递进失效时补实测。

**测试环境清理。** 直接创建且持有主键或句柄的顶层资源、进程必须通过公开接口或已持有的主键、句柄精确回收并核实清零。无公开删除入口的异步派生物，经确认受独占租约或唯一前缀隔离、不污染共享状态且不妨碍后续测试，回执注明非阻塞已知派生残余；直接资源不得改列派生残余。事前使用独占租约或唯一前缀，禁止为单次验收绕过业务层反查全库或全存储。清理投入不得超过验收本身，现有工具有限尝试未果即停止追加工程；合格残余直接记账，直接资源未清零、共享污染、后续阻塞或隔离不明等未决事项一次汇总交操作者裁决。

**输出与完成条件**为绑定版本的静态、执行及集成结果、退出状态和夹具清理结果。缺权限、缺外部服务、执行失败和仅编译分别注明。必需验收已取得通过回执、有效递进证明或适用人工豁免后交给 ship。

在隔离验证中，`--offline` 向准备动作传递 `FORGE_VERIFY_OFFLINE=1`。各动作负责选用工具的离线选项或已预热的缓存。将锁文件、配置、模块及其他固定输入列入动作的 `inputs`。通过参数传入由程序写入的输出路径。

策略摘要 `policy_sha256` 绑定实际和配置环境、超时、有序准备与验证阶段及其条件、动作定义、解析器、显式声明的仓内程序、可识别的解释器脚本和固定输入。仓内文件锁定提交中的对象和模式，实例脚本及输入绑定内容。审批和 readiness 读取策略时无需按调用者 PATH 查找外部程序。

复用键 `reuse_key` 还绑定 repo、基线、候选和变更清单摘要，另含 PATH、执行工具的实际路径与文件版本、离线选项和夹具等条件。仅替换外部工具时，既有证据的策略资格保持不变，再跑完整验证会重新执行。worktree 下请用可信的绝对 PATH 目录。不要通过 PATH 从检出目录或 `.workbench/runs/` 加载裸命令。isolated 下经相对 PATH 选中的项目程序须由目标提交锁定。

项目动作的相对程序和 `inputs` 按选定提交校验。doctor 检查路径格式及现存登记仓的适用 verify/prepare 仓内输入，forge verify 在指定 SHA 校验实际文件与程序可执行位。私有适配器的文件在实例目录检查。选中动作及有效准备动作的 `inputs` 在隔离检出、安装或准备前按目标提交树预检，缺件立即拒绝。实际检出按 `forbidden_paths` 检查含 ignored 和未跟踪的文件/目录，违规或检查失败即拒绝。复用、命名及缩减不免预检。

若目标提交包含 Git 子模块，先在所选本机工作树准备各层子模块。验证器从这些本地仓库按 gitlink 固定的提交重建隔离检出；缺少工作树或对象时报告准备失败。

两种环境均可用 `--fixture-env NAME=/absolute/file` 提供普通文件，可以重复指定不同名称。名称以 `FORGE_FIXTURE_` 开头，或带有 `_TEST_FILE`、`_TEST_ARCHIVE`、`_FIXTURE_FILE`、`_FIXTURE_ARCHIVE` 后缀。验证程序从环境变量读取仓外私有临时目录中的只读副本。账本记录名称与 SHA-256；涉及版本的夹具由测试核对预期摘要。action 与 stage 可声明 `required_fixture_env`，选中范围内的必需名称必须由显式 `--fixture-env` 提供，缺少变量或普通文件时在检出和准备前拒绝。

`.workbench/runs/<task-id>/` 只存日志、报告、回执和轻量校验数据（含轻量脚本和夹具）。禁止在 runs 内创建完整 Git 检出、工作树或 target、node_modules 等重型构建目录；在 /tmp 或 forge verify --isolated 管理的临时检出中准备并运行，用后即清。运行 `forge ledger prune --runs-only` 预览超过实例保留期的终态任务目录，携带 `--apply` 清除这些运行产物。规格和正式回执保留。

## 外部与端到端验证脚手架

编写外部或端到端脚本前先查 `forge instance show harnesses <repo> --json`。编写远端或浏览器脚本前先做最小真机探针，核实实际路由、DOM、API；核对冻结的真机门禁已实际执行及取证，无法运行时标记缺口。自研验证流程强制拆为 setup（建夹具和 lease 清单）、stage（分段执行、独立回执）、teardown（统一回收并核验）；各环节可复用共享底座。禁止失败即全销毁的单体脚本。区分业务断言失败与脚手架自身异常，后者（含超时、选择器和约束错误）连续三次立即停机诊断。

单文件且复用底座的薄脚本，≤200 行及 201–300 行均免预审。其他自研脚手架（包括 >300 行或多文件新框架）运行真实远端前必须通过一轮单角色轻量架构评审，核对底座复用、三段解耦、`forge git drift` 容忍、幂等清理、脱敏及上移为实例底座的必要性。免预审仍须探针和熔断。

## 运行产物与收尾

每个 prepare 单独使用仓级或全局 `prepare_timeout_ms`，缺省取 `max(300000, timeout_ms)`。离线准备失败时核查日志，缺缓存则预热或去掉 `--offline` 重试。

收集验收报告、日志和回执并保存到任务运行目录顶层，及时清理临时克隆和重型压测目录。关账后用 `forge ledger prune --heavy-runs --task <task-id>` 预览本任务候选，核对保留项与删除范围后用 `forge ledger prune --heavy-runs --task <task-id> --apply` 执行。
