# 隔离验证、失败解析与历史夹具

一次升级测试可能用到当前提交、旧版本归档、旧版 CLI 和本地的验证脚本。
交付时要把实际执行的提交、固定输入和阶段顺序对应起来。例如开发目录已有依赖，
同一套测试在新建的 checkout 中却可能连入口都无法加载。

本章描述 v0.13.32 的验证策略。验证器把候选提交、执行条件、阶段结果和回执分别记录，
历史夹具准备器则把旧版本的来源提交与产物字节固定下来。

## 真机契约与验证证明

涉及外部 CLI、Daemon、OS、数据库或外部 API 协议的任务采用 Live Contract First。技术规格派生前的只读探测提供真实参数、输出或载荷结构以及退出或响应状态；测试规格据此明确真实入口的非交互实测门禁与断言。执行者核对当前候选、目标版本或环境、实测输出和状态，并保留脱敏证据位置。计划、阶段及共享脚手架安排均须覆盖适用的真机门禁。无法实测时报告具体缺口和待验证契约，Mock、夹具及编译结果可分别证明隔离回归和构建，不能充当真机通过回执。

## 先选定候选，再准备 checkout

`forge verify --task <任务> --repo <repo> --cwd <任务 checkout> --mode all` 从选中的 checkout 读取完整 HEAD，
核对登记 repo、Git 公共目录以及唯一匹配的开放任务和挂载。普通分支按挂载分支匹配，
分离 HEAD 时按已记录的候选匹配。快照同时保存冻结轮和各证据类别的最低有效事件序号。
入口拒绝 Git 状态报告的已跟踪改动、未跟踪文件及子模块改动。冻结规格或用例漂移也会阻断执行。
完整验证要求已有冻结，且目标 repo 解析出至少一个验证阶段。缺省环境为 `worktree`，repo 级配置可覆盖全局环境。

| 环境 | 从何执行 | 适用条件 |
| --- | --- | --- |
| `worktree` | 在干净任务 checkout 原地运行，跳过 `prepare` | 项目依赖已准备好。允许复用该 checkout 中 Git 忽略的依赖目录 |
| `isolated` | 在 checkout 之外新建临时 Git repo，从本地对象库浅取候选 SHA，再分离 checkout | 需要从提交重建文件树并使用新的 HOME。可用 `--isolated` 选择 |

隔离 checkout 按提交树中的 gitlink 路径和对象 ID 递归准备子模块。
来源是对应的本地子模块 repo，对象缺失会在准备阶段报错。
准备 Git checkout 时只允许 `file` 协议，关闭 Git 钩子、全局与系统配置及替换对象。
checkout 文件来自指定 SHA 的树，子模块对象来自本地子模块 repo。
配置阶段的基线 SHA 来自同一规范变更清单，若与候选不同则从同一本地对象库额外浅取该提交及树快照；等于候选时直接复用。
两次浅取均不写引用、远端或 FETCH_HEAD，也不递归拉取旧子模块。声明的基线无法解析或浅取失败时，验证在 `checkout preparation` 阶段终止。

隔离运行设置临时 `HOME`、`TMPDIR` 和 `GIT_CONFIG_NOSYSTEM=1`，沿用调用方的 `PATH` 与 `LANG`。
任务运行目录 `.workbench/runs/<task-id>/` 仅保存日志、报告、回执及轻量校验数据。完整 Git 检出、工作树、target、node_modules 等重型构建目录应放在 /tmp 或 `forge verify --isolated` 管理的临时检出，用后清理。Guard 会拒绝直接向 runs 内创建 Git clone 或 worktree 的操作。
动作仍以调用者权限访问宿主文件和网络。Git 重建完成后，完整验证先查找可复用回执。

```mermaid
flowchart TD
    Head["固定当前 repo 的基线和候选"] --> Scope["选择执行环境、阶段和有效准备动作，比较提交树"]
    Scope --> Check["静态预检 inputs 和必需夹具，绑定策略摘要"]
    Check --> Env{"执行环境"}
    Env -->|worktree| Local["复用干净工作树"]
    Env -->|isolated| Temp["重建 checkout 和子模块，隔离 HOME"]
    Local --> Tools["绑定本次执行程序"]
    Temp --> Tools
    Tools --> Reuse{"可复用完整回执？"}
    Reuse -->|是| Prior["复核并返回原回执"]
    Reuse -->|否| Inherit["判定可继承的阶段"]
    Inherit --> Prep{"隔离且有准备动作？"}
    Prep -->|是| Run["复核准备动作，按序执行并逐步复核"]
    Run -->|全部成功| Stages["按依赖逐阶段实跑、继承或阻断"]
    Prep -->|否| Stages
    Stages --> Receipt["复核候选与输入，发布回执"]
```

### 隔离环境怎样准备依赖

有效验证计划的 `prepare` 按顺序引用 `purpose: prepare` 动作。空列表直接进入 `stages`，锁文件类型不参与分支判断。
例如依赖安装和代码生成分别是两个动作，验证器先统一核对两者的工作目录、程序和固定输入，
再按各自的 `cwd` 和 `argv` 运行。生成物应作为输出参数传入，固定的清单、锁文件与配置列入 `inputs`。

动作从 `FORGE_VERIFY_CHECKOUT`、`FORGE_VERIFY_SHA` 和 `FORGE_VERIFY_ENVIRONMENT` 读取目标。
`--offline` 向准备动作传递 `FORGE_VERIFY_OFFLINE=1`。动作负责选择工具的离线参数或预热缓存，
网络访问仍由运行环境控制。

每个准备动作和验证阶段单独计时。阶段时限依次取自身的 `extensions.stages.<id>.timeout_ms`、所选命名计划显式设置的 `timeout_ms`、`extensions.verification.repos.<repo>.timeout_ms`、全局 `extensions.verification.timeout_ms`（默认为 120000 毫秒）。
准备动作依次取命名计划的 `prepare_timeout_ms`、`repos.<repo>.prepare_timeout_ms`、全局 `prepare_timeout_ms`；全局未声明则取 `max(300000, 全局 timeout_ms)`。
各时限均为不超过 2147483647 的正整数，生效值进入策略摘要。

任一步非零退出、超时或被信号终止，立即停止后续动作和验证阶段。
离线准备失败时查看原始错误。若缺依赖缓存，先预热缓存或去掉 `--offline` 重试。
每步成功后复查夹具、HEAD、已跟踪文件和 gitlinks。安装过程若改写已跟踪的锁文件，
会在该步完整性检查时报错，后续代码生成不会启动。新建的未跟踪依赖目录不计入这项检查。

**代码路标。** `src/ledger/delivery-checks/execution.ts` 读取和重核候选快照，
`src/verify/wb-verify.ts` 串接验证流程，`src/verify/isolation/verification-checkout.ts` 准备环境并复查，
`src/verify/isolation/verification-gitlinks.ts` 管理子模块对象与 checkout 身份。
`src/verify/execution/verification-prepare.ts` 负责准备预检、执行和逐步复核。

## 阶段执行、回执与失效

完整验证（`forge verify --mode all`，也适用于默认的 all 路径）先比较当前任务挂载 repo 的基线和候选两棵提交树。
新增、修改、删除和重命名两端都进入变更集，未提交内容和其他 repo 的差异不参与。结果按 repo 相对 POSIX 路径去重并确定性排序。
基线等于候选或两树无差异时，变更集为空。无法唯一定位快照、读取差异或按行无损记录路径时验证失败，并报告原因。

`extensions.actions.<id>` 注册动作的 `purpose`、`cwd`、`argv` 和相对动作 cwd 的 `inputs`。
`extensions.stages.<id>` 引用动作并声明 `when_globs`、`exclude_globs`、依赖和重试等阶段属性。
`extensions.verification` 选择有效 prepare、stages、环境、profiles 及其他运行策略。详细配置见[实例配置与扩展契约](../03-workbench/instance-configuration.md)。

同时省略 `when_globs` 与 `exclude_globs` 的阶段无条件选中。有过滤条件时，逐个变化路径判断：满足包含规则且未命中排除规则的任一路径即可触发阶段。没有包含规则时任意未排除路径均可触发。
阶段动作及解析器声明或可推导出的输入发生变化时，即使过滤未命中，阶段仍被选中。隔离环境的有效准备动作输入变化也会触发阶段；因果影响沿 `depends_on` 传播，无条件选中本身不产生传播。
阶段还可声明 `always: true`，即使条件未命中或变更集为空也会选中。缺省为 `false`。
每次完整验证均须实跑 `always: true` 阶段，仍受依赖失败阻断及快速停止规则约束。选中的 always 阶段也阻止整批复用。
选中的阶段按原配置顺序逐项处理，可核验的阶段证据允许继承。实跑时将阶段 `options` 接在动作 `argv` 后面。
项目内工作目录映射到候选 checkout，工作台侧动作使用声明的本地目录。
阶段可通过 `FORGE_VERIFY_CHECKOUT`、`FORGE_VERIFY_HEAD`、`FORGE_VERIFY_ENVIRONMENT`
和 `FORGE_ACTIVE_STAGE` 识别执行上下文。启动前先检查阶段目录，
运行由监督进程施加超时并捕获经脱敏合并的标准输出和错误输出。
完整验证默认继续串行执行其余可执行的选中阶段。任何未豁免失败都会使整轮失败，后续成功不会抵消失败。
`extensions.verification.fail_fast: true` 可在首次未豁免失败时立即停止；全局默认 `false`，
`extensions.verification.repos.<repo>.fail_fast` 独立覆盖，显式 `false` 可覆盖全局 `true`。两级均仅接受布尔值。
准备、输入、快照或运行完整性检查失败仍立即中止。

验证阶段可声明 `flaky_retries`，仅接受整数 0 到 2，省略等同 0。
只有已启动且正常非零退出、无终止的阶段才会按配置追加尝试，每次独立使用阶段时限并复查启动条件。
首次成功立即停止，启动失败、信号、超时或其他终止立即结束。若追加尝试无法启动，保留上一次真实失败结果和本次启动异常诊断。耗尽预算后按最终结果应用失败、依赖阻塞、fail_fast 和豁免规则。
准备动作只执行一次。中间失败保留脱敏日志及重试信息，最终结果的输出、指纹和豁免以最终尝试为准。

选定阶段及本次有效准备动作后，静态预检在隔离检出和准备执行之前核对其声明的相对路径 `inputs`，
项目内输入须存在于候选提交树。动作和阶段可声明 `required_fixture_env`（非空夹具变量名数组），
选中范围内的要求均生效，须通过 `--fixture-env` 显式提供对应可读的常规文件。
缺失输入或必需夹具时立即报告并失败，执行时仍复核完整性。
`forge doctor` 检查声明输入。实际 checkout（包括未跟踪及忽略文件）按有效 `forbidden_paths` 检查，
在准备前、运行及复用前的检查均适用，命名计划与缩减同样受约束。静态预检在重型操作前完成，目标为低于一秒，避免为可提前识别的输入缺口准备依赖或检出。

阶段可声明 `extensions.stages.<id>.depends_on`，引用当前阶段之前的其他验证阶段 ID。
默认无依赖。Forge 校验每份有效验证列表的引用和顺序，拒绝重复、非法或未知依赖 ID、非验证引用、自引用与环，
也拒绝缺失或位于当前阶段之后的依赖。完整验证的声明清单就是执行顺序，Forge 不自动补选或重排。显式启用的任务活动阶段可通过 `--stage` 选择闭包，详见下文。

仅直接依赖决定能否启动或继承阶段。条件未选中、执行成功、合法继承或有效豁免的依赖满足条件。
若任一直接依赖未豁免失败或因其依赖受阻，当前选中阶段不启动，阻塞沿选中的依赖逐层传递。
未被条件选中的阶段不转传阻塞，独立阶段仍执行。超时等非正常终止不可豁免。

完整验证和活动阶段定向验证中实际启动的选中阶段还会收到相应基线 SHA（`FORGE_VERIFY_BASE_SHA`）和清单绝对路径（`FORGE_VERIFY_CHANGED_FILES_FILE`）。
清单位于本次验证的私有临时目录，只读，每条路径以 LF 结尾，保留空格和非 ASCII 字符，空集为零字节。
`worktree` 和 `isolated` 均覆盖同名继承变量。Forge 在成功、失败或超时退出时删除本次清单，创建或写入失败会终止验证。
每次启动（含重试）及发布时核对注入的基线与实际清单字节，确保等于规范选择结果。
隔离 checkout 中的基线与环境变量 `FORGE_VERIFY_BASE_SHA` 使用同一 SHA，阶段可用 Git 读取旧文件 blob、比较基线和候选树，
同时保持候选的分离 HEAD 和干净工作树。
准备动作、单项定向验证（--kind）与独立的 `forge instance run <stage>` 沿用各自的环境契约。

回执的 `meta.selected_stages` 按配置顺序记录被选中的阶段 ID，`meta.skipped_stages` 按配置顺序记录条件未命中且未声明 `always: true` 的阶段，
每项形如 `{id, reason: "no_matching_changes"}`。因依赖受阻的选中阶段按顺序写入可选的
`meta.blocked_stages`，每项形如 `{id, reason: "dependency_failed", blocked_by: ["build"]}`，
其中 `blocked_by` 列出全部直接阻塞阶段。快速停止之后未访问的阶段没有执行或阻塞记录。
`meta.stages` 按顺序记录实际执行和继承的阶段结果。实际执行结果包含各阶段的退出码、终止状态、适用日志及豁免见证。
继承结果通过 `reused: true` 区分，并以 `reused_from_sha` 和 `reused_from_seq` 追溯原始实跑的提交 SHA 和回执序号。
完整验证每轮只写入一条完整回执，未执行阶段不能申请阶段豁免。
阶段结果的 `duration_ms` 为本次阶段实测经过时间（毫秒），包含该阶段的重试，和每次尝试的超时上限不同；准备动作时限独立。新回执中的阶段继承、条件跳过与依赖阻断可记 0，旧回执缺少字段时耗时未知。整批复用保留原 `receipt_seq`，本次未重新执行，返回的 `results[].duration_ms` 置为 0；可按原序号回查历史回执的原始耗时。
单次执行沿用原结果格式，多次实跑记录实际总次数 `attempts`（2 或 3），仅重试后成功记录 `flaky_recovered: true`。
回执按阶段配置上限、退出状态及恢复标记核验次数，拒绝矛盾字段和继承结果上的重试字段。
条件选择 v2 用 `meta.selection_version: 2` 标识。回执用 `meta.base_sha` 和 `meta.changed_files_sha256` 绑定基线和规范清单内容。
即使所有条件均未命中，声明 `always: true` 的阶段仍然选中。若选中列表确实为空，准备及发布前检查成功后可记录通过，此时执行结果为空。
未配置阶段、准备或执行失败及缺少所需证据仍按原规则判定。

完整验证用任务与 repo 对应的执行租约协调重叠调用。相同候选已有运行时，重复调用会收到在跑提示，
可显式用 `--replace` 请求接替。配置 `max_concurrent` 后，完整验证等待可用的并发名额。
发布回执前（含部分失败回执）再次检查原任务快照、执行 checkout 的 HEAD 与已跟踪文件、子模块身份、策略、程序、声明输入、清单和夹具摘要。
文件见证在稳定观察中记录路径、真实路径、设备、inode、模式、属主属组、大小、mtimeNs、ctimeNs 和内容 SHA-256。
单次读取绑定文件描述符，并复查 stat、实际路径、身份和摘要。若该次仅 ctimeNs 漂移，可完整重读一次，第二次须稳定且其他身份字段和摘要均一致。
两次稳定观察间仅 ctimeNs 变化可接受，例如扩展属性变更。该规则仅适用于验证文件见证，日志等用途仍有各自的严格校验。其他身份、权限、大小、mtime 或内容变化，包括等长改写后恢复 mtime，均拒绝保存。无法证明一致时同样拒绝。
回执写入与已取得的租约完成在同一事务中记录。退出时释放租约并清理本次临时目录。

独立评审收敛、至少主要阻断清零且候选 SHA 稳定后，由 executor 执行重型完整验证。
预计超过两分钟的长命令在后台运行，标准输出和错误输出写入任务运行日志。执行者仅在完成、阻塞需裁决或异常止损时回报。
主控按预计量级为 `wait_agent` 设置一次充足上限（例如 600–1200 秒），依靠原生消息提前唤醒。
线上观测优先使用 `gh run watch --exit-status`、`kubectl rollout status --timeout=<时限>` 等带结束条件的阻塞命令。禁止用高频 `sleep` 或 `write_stdin` 短轮询。

独立于 `forge verify` 的手工终验，包括全量端到端、压测和人工走查，必须使用 `forge ledger record --kind manual --status pass|fail`（语法概览）按实际结果登记。该回执进入 `verify` 归因和未解决失败门禁。禁用 `note` 替代。

`pass|fail` 表示二选一。先将 `TASK` 设为任务 ID，`REPO` 和 `BRANCH` 设为任务已挂载的仓库名和分支，`HEAD` 设为实际验收的完整提交 SHA，`SUMMARY` 设为非空的实际结果摘要。验收通过时执行以下命令。验收失败时将 `--status pass` 改为 `--status fail`，在摘要中记录实际失败项和观测结果。

```sh
forge ledger record "$TASK" --kind manual --status pass --summary "$SUMMARY" \
  --repo "$REPO" --branch "$BRANCH" --sha "$HEAD"
```

新提交或评审打回导致候选作废时，停止旧轮并重新核对评审范围。新候选须重新取得有效完整回执，其中阶段证据仅可按下述阶段继承规则沿用。

阶段达到自身有效 `timeout_ms` 且日志显示 0 项业务失败时立即止损，禁止记为通过或以相同条件和上限重试。
报告已跑文件数、耗时分布、实际耗时、超时配置和脱敏证据。缺数据标为未知。
主控请操作者裁决调大适用的阶段或验证计划 `timeout_ms` 或排查环境、拆分测试，主控和执行者均不得自行调参或改实例。

### 活动阶段定向验证

仅在已显式启用 [Phase Checkpoint](phase-checkpoint.md) 且目标处于 ACTIVE 阶段时，使用可重复的 `forge verify --stage <id>` 请求配置验证阶段。
显式阶段及全部上游依赖去重，按有效配置顺序执行，`when_globs` 不跳过它们。未知 ID 和自定义验证命令混用时报错。
变更清单来自本阶段起点至候选。定向选择默认全部实跑，同时记录增量证明，供后续完整验证按相同条件继承。仍使用现有执行环境、租约、快照校验和监督进程。

真实工具回执的 `kind` 为 verify，`meta` 记录 `verification_scope: phase`、`phase_id`、
`requested_stages`、`selected_stages`、策略摘要、冻结序号及实际结果。失败、漂移或绑定不匹配时不能签收。

阶段回执用于阶段签收。readiness 和 close 另需当前冻结、策略、实时 HEAD 对应的任务级全量工具回执，
使用 `forge verify --mode all` 并省略 `--stage`。即使显式选择覆盖全部配置阶段，也仍属于 phase scope，不能充当最终全量回执。

### 命名计划与显式缩减

`extensions.verification.profiles` 下按名称声明验证计划，可以在仓级覆盖同名定义。
`forge verify --mode all --profile acceptance` 选择已配置的命名计划，回执以 `meta.verification_profile` 区分。
`required_profiles` 中每个名称均须满足任务级全量验证门槛；默认计划的通过回执不能自动满足命名计划。

`--narrow-stage <stageId=reason>` 可重复传入，理由必须非空、单行、最长 512 个字符（JavaScript 字符串长度）且有证据依据。只能缩减已选中且非 always 的阶段，
用 `meta.narrowed_stages` 独立登记，不生成对应阶段的执行结果；若找到候选原始证明则附 `prior_pass_seq`、`prior_pass_sha` 及增量摘要。
只有独立有效的原始实跑通过证明能覆盖同计划、当前因果输入及依赖，缩减才能满足就绪判定。
缩减项自身不能充当阶段继承来源，含缩减的回执也不能用于整批复用；缺证须实跑。输入与禁区检查仍然执行。

### 两种摘要各自回答什么

**策略摘要（`policy_sha256`）**描述应当验证什么。它绑定实际环境、配置环境、超时、有序的
`prepare` 和 `stages`、各项 ID、阶段配置、动作定义、`argv`、`options`、`cwd` 和 `failure_parser`。
已声明的 `when_globs`、`exclude_globs`、非空 `depends_on`、有效 `fail_fast: true`、`always: true` 和非零 `flaky_retries`，以及动作和阶段声明的 `required_fixture_env`、有效的非空 `forbidden_paths` 和命名计划标识均纳入摘要。
仅在其余摘要材料完全不变，且使用默认计划、无依赖、默认继续执行、有效 `forbidden_paths` 为空、所有 `when_globs`、`exclude_globs`、`required_fixture_env` 省略、`always` 和 `flaky_retries` 为默认值时，才保留对应旧策略摘要。
即使 `worktree` 跳过准备，准备声明仍参与计算。项目显式声明的相对程序、可识别的解释器入口脚本
和 `inputs` 绑定候选提交里的路径、blob 对象 ID 和文件模式。读取提交树时忽略本地 `refs/replace`。实例目录内的程序、脚本和声明输入按内容绑定。
解析器适用同样的规则。声明中写明的绝对程序路径属于配置。读取策略时无需按调用者 PATH 搜索外部工具，
宿主机上工具的实际位置、版本和可用性不改变摘要。repo 的有效 `max_parser_input_mb` 偏离 4 时纳入摘要，省略或显式设置 4 都使用原摘要材料。有效上限变化后，该 repo 须按当前策略重新验证，旧策略回执不能用于复用、递进或吸收。已有 repo 覆写使有效值保持相同时，全局上限变化不影响该 repo。

**复用键（`reuse_key`）**回答本次调用能否沿用完整回执。查重前，验证器为实际准备动作、
阶段和配置的失败解析器绑定程序路径、真实目标与文件版本。即便阶段成功、没有调用解析器，
替换解析器工具也会使下一次验证重新执行。键还包含策略摘要、`--offline`、Bun 版本、平台、
架构、Git 和 Bun 程序见证、PATH、LANG 以及按名称排序的夹具内容摘要。
`worktree` 还纳入 Bun 缓存目录设置、checkout 路径和子模块身份。夹具原始路径可以更换。
复用键还绑定 repo、基线、候选和规范变更清单的摘要，包括无条件阶段读取清单的场景。
清单的临时路径不进入复用键。缺少这些绑定的历史回执无法用于复用。

定向验证（`--kind`）单独记录结果。隔离环境中仍会核验并执行准备动作，无需解析未运行的完整验证阶段或其失败解析器。

**执行时的 PATH 边界。** `worktree` 拒绝通过相对 PATH 项选中的裸命令。绝对项及其链接也不能
把工作台目录（含 `.workbench/runs/`）、目标 checkout 或已登记工作树中的程序当成外部工具。
显式声明的实例脚本仍按内容核验。
在 `isolated` 下，经相对 PATH 选中的项目程序必须位于隔离 checkout 内，且与候选树的可执行文件一致。
其仓内路径、对象 ID 和模式进入执行见证，临时 checkout 的路径不影响跨次复用。
启动前重新核对程序并以绝对路径执行，复用和发布回执前复查见证。这里检查 Forge 直接启动的程序，
不追踪工具内部派生的任意命令。同权限进程仍可能在最后一次检查与系统打开文件之间替换目标。

整批复用从同一任务、repo、分支、SHA 和有效冻结轮内的通过回执查找。
通过回执须与当前环境、策略、复用键和阶段顺序匹配，且所有继承引用须追溯到合法原始实跑。
当前完整证据的消费入口（包括 CLI 快路、就绪和交付）还检查候选回执之后的相关工具验证记录，包括活动阶段定向验证和其他 SHA。
选中阶段受阻、失败、终止、缺少可信结果，或证据破损，均使原整批证据失效。
以后单独取得的 phase pass 不恢复旧整批回执；合法的后续无关记录不影响已有资格。
历史签收使用签收时的截止序号，不受后来事件反向修改。整批快路失效后按阶段查找，重新发布完整回执。
返回 `reused: true` 时，`receipt_seq` 指向原回执。按失败指纹获得豁免的阶段需要重跑，再取得当前指纹。

阶段继承独立于同 HEAD 整批复用。任务级完整验证仅对选中且非 `always` 的阶段考虑最近有效实跑通过记录。
从新到旧核对工具 verify 事件的哈希链、来源与角色、任务、repo、分支、冻结轮、证据水位、元数据、提交、选择范围与策略。
合法部分失败的其他实跑零退出且无终止阶段仍可成为来源，整轮仍为失败。合法未选中或明确跳过目标阶段的记录允许继续查找。
目标阶段受阻、非零退出（含已豁免的非零退出）、终止或未豁免失败截断旧通过记录；
启动失败、failed_phase、破损记录或不可信引用也不能越过。缺少证明的最近实跑须重跑。

来源必须严格早于目标，仅真实零退出、无终止且有匹配的 `incremental_policy_sha256` 与 `incremental_execution_sha256` 才可继承。
核对完整依赖闭包的实际选择覆盖、工具与 PATH、工作树 gitlinks、参数、动作及输入、offline、夹具摘要及必需夹具。
来源环境须相同或由 `isolated` 覆盖 `worktree`，实际准备绑定也须可证明等价。
两端均按各自选择重建规范变更清单，基线 SHA 必须一致。同 SHA 还要求规范清单一致，可继承无 `when_globs` 的阶段。
跨 SHA 则要求自身及传递上游具有有限路径过滤条件，且完整提交差异未影响其包含与排除条件、命令路径、声明输入及相关准备输入。
活动阶段定向验证的实跑来源同样适用，阶段基线前移或覆盖不足时须重跑。
每次消费继承结果都核验 `reused_from_seq` 与 `reused_from_sha` 指向的原始实跑，而非中间继承记录。
旧合法回执仍可读，缺少新增完整执行证明时须实跑。CLI 分别统计实跑、继承、条件跳过和显式缩减数量。

### 跨冻结的同 HEAD 阶段继承

存在有效的 `SPEC_AMENDED` → `SPEC_FROZEN` 链时，可以在同一任务挂载、同一 HEAD 下复核较早有效冻结窗口中的原始阶段实跑。除上述来源、工具身份、哈希链、记录结构、范围、序号及依赖闭包要求外，两轮全局有效 `policy_sha256`、阶段增量策略和执行摘要、基线、规范清单、声明输入、夹具、offline 标记及环境均须满足上述一致性证明。

较新真实失败、破损记录、相关依赖失败、策略或输入证明变化、缺失合格来源时，停止相应继承并实际运行。跨冻结未触及的独立阶段可继续追溯合格来源，仍须核对实际失败见证。整批复用只适用于当前有效冻结内的完整回执；跨冻结通过阶段继承写入当前冻结的新回执。各仓角色评审水位仍按适用失效事件独立判断，仓选择不改变任务级验证门槛，参见[规格修订](spec-and-freeze.md)和[固定版本评审](review-model.md)。

代码路标为 `src/ledger/domain-queries/verification-freeze-window.ts`、`verification-origin.ts`、`incremental-evidence.ts`。

### 验证预演

候选固定、任务冻结后可运行：

```sh
forge verify --task "$TASK" --repo "$REPO" --plan --json
```

预演根据配置、有效 profile、环境、选择条件、阶段依赖、禁区、静态输入和夹具见证以及历史来源，给出阶段 `run`、`skip`、`reuse` 或 `blocked_preflight`、有效 `timeout_ms` 和适用的候选来源、原因。支持 `--json`，不得与 `--kind`、自定义命令、`--replace` 或非 all mode 同用。

预演只读账本，不获取执行租约、不创建检出、不执行准备或验证、不写证据。正式执行仍要重新预检、观察执行输入；预演的 ok 只表明静态预检结果。配置、候选或输入变化均可改变计划。共享环境前进或分叉时，先用 [git drift 三路归责](../04-operations/cli-and-troubleshooting.md)判断影响，再预演和实跑，漂移分析及预演均无正式通过效力。

`src/verify/execution/verification-preparation.ts` 集中只读的配置、执行快照、活动阶段、环境、准备动作、规格清单及相关静态检查准备，供 `src/verify/verification-plan.ts` 与 `src/verify/wb-verify.ts` 共用。两入口保留各自的执行边界和证据发布职责。增量证据评估在 `src/ledger/domain-queries/incremental-evaluation.ts` 中显式建立每次评估的输入及缓存，由 `incremental-evidence.ts` 组织来源验证及证据判定；后续真实失败仍可使原始通过证据在新一轮评估失效。回归见 `tests/verify/verify-plan.test.ts` 的预演与实跑对照及 `tests/verify/incremental-proof-regressions.test.ts` 的评估隔离。

### 实跑阶段为何没有继承

`forge verify --mode all --json` 的实际启动阶段结果及对应账本事件记录 `non_inherited_reason`，
可附 `non_inherited_detail`。通过或失败均记录，整批复用、阶段继承、跳过、显式缩减和未启动阶段省略这两个字段。
`forge verify --plan` 只读预演在决定实跑时给出同样的原因；已有的 `invalidation_reason` 仍保留。
诊断按现有继承判定顺序取首个实际阻因，有符合资格的历史来源时继续沿用。

| 原因 | 含义 |
| --- | --- |
| `no_reuse_flag` | 本次显式指定 --no-reuse，优先于 always |
| `always_stage` | 阶段声明 always 为 true |
| `no_prior_receipt` | 此阶段无历史候选 |
| `no_prior_receipt_in_freeze` | 当前冻结轮缺候选，早轮有通过回执且无法按跨冻同 HEAD 例外沿用 |
| `dependency_reexecuted` | 依赖导致本阶段须实跑，可附 depends_on: 阶段 ID |
| `affected_paths_changed` | 跨提交差异命中有效路径过滤或动作、准备输入，可附 1–3 个仓内相对路径样例 |
| `unconditional_cross_commit` | 跨提交且缺少有限路径过滤条件，无法证明未受影响 |
| `policy_or_execution_changed` | 增量策略或执行证明、环境、夹具等不一致 |
| `prior_stage_not_passed` | 最近历史候选未通过或缺少原始实跑证明 |
| `history_or_scope_ineligible` | 历史或范围不符合沿用资格 |

动作或输入变化先导致指纹失配时，记录策略或执行不一致；只有前序证明相等且实际路径影响判定命中时，
才记录路径原因。详情最多 160 字符，敏感、绝对路径或无法安全展示的样例省略。
Observatory 的任务证据历史及最近通过、失败摘要显示这些诊断标签，历史回执缺字段时无标签。
诊断仅用于解释，无需改写旧回执，不参与策略摘要、复用键、历史资格或就绪判定。

交付就绪检查按当前 SHA、冻结轮、证据下限、允许的验证环境、策略摘要和阶段结果判定正式回执。
它还按当前 repo 的基线、候选及策略核对选择和跳过记录。合法的条件跳过和经核实的继承满足对应阶段的就绪判定，其余既有门槛仍适用。
依赖受阻、选中阶段缺少合法结果、阶段顺序错误或豁免及继承引用无效的回执无法通过就绪检查。
无条件策略下，完整覆盖实际阶段且符合原校验的历史通过回执仍可用于就绪判定。
复用键用于 `verify` 的调用去重。比如只替换夹具字节会让下一次调用的复用键改变，
而更改已声明的解析规则还会使旧策略摘要失配。

**代码路标。** `src/workflow/workflow-config.ts` 计算策略，
`src/verify/execution/verification-stages.ts` 执行阶段，`src/verify/execution/verification-run.ts` 发布结果，
`src/ledger/domain-queries/incremental-diagnostics.ts` 解释实际阻因，
`src/verify/receipts/verification-reuse.ts` 和 `src/verify/receipts/verification-receipt-reuse.ts` 判定复用。

### 报告中的四种结论

下表是报告的观察结论。工具记录执行回执用 `pass` 和 `fail`，回执是否足以证明验收由适用的检查深度决定。

| 结论 | 可核对的事实 | 判定边界 |
| --- | --- | --- |
| 通过 | 实际运行退出 0 且无异常终止，或取得符合当前条件的通过回执 | 回执须按配置顺序覆盖全部阶段的选择判定，并记录选中阶段的实际结果或可核验的合法继承结果。经核实的全量跳过可通过。存在有效豁免时，保留原阶段非零退出与豁免引用 |
| 仅编译 | 构建或编译命令成功。工具可记录 `kind: build`、`status: pass` | 证明编译成功。任务记忆把单项构建标为 `compile_only`。已执行的测试或完整阶段需要各自的回执 |
| 失败 | 阶段返回非零、超时、被信号终止，或准备、执行、复核发生错误 | 报告已执行阶段及退出码、终止原因或失败阶段。绑定仍一致时，准备或复核中止也可能留下 `startup_failure` 失败回执 |
| 缺证据（未验证） | 所需阶段未运行，环境或权限缺失，或已有结果与当前候选、冻结轮、策略无法匹配 | 列明涉及的验收项及原因。前一阶段失败可与后一阶段缺证据同时出现 |

`--kind lint|test|build|hurl -- <命令>` 记录单项执行回执，元数据使用 `mode: targeted`。
测试运行器即使没有选中用例，也可能返回 0。用例是否执行需要从实际输出或持久化结果核对。
例如升级套件先执行构建，兼容性测试因缺少夹具无法启动时，应分别记录编译成功、测试启动错误
和兼容性行为仍未取得执行证据。普通工具观察或手写结论的来源与正式执行回执也应明确标示。

**代码路标。** `src/verification-contracts/verification-receipt.ts` 判定完整阶段结果，
`src/ledger/readiness/readiness-evidence.ts` 应用回执，`src/ledger/readiness/readiness-gaps.ts` 解释缺口，
`src/ledger/memory/memory-evidence.ts` 投影单项证据的深度。

## 证据递进的仓库红线

在 `extensions.verification.non_advanceable_globs` 配置可阻止证据递进的路径。仓级 `repos.<repo>.non_advanceable_globs` 整体覆盖全局列表，显式 `[]` 清空，省略则继承，默认没有红线。使用以 repo 根为基准的相对路径 glob，通配符为 `*`、`**`、`?`。空白、绝对路径、越界段和非法通配符语法报告配置键及下标。用 `forge instance contract verification` 和 `forge doctor` 核对。

递进按完整 Git 差异匹配，覆盖新增、修改、删除和重命名两端，也包括生成文件和锁文件。命中任一规则须在目标版本补实测。详见[证据递进](ledger-and-evidence.md#证据递进)。

## 失败解析与存量基线豁免

要判断修复后的失败是否仍属于已确认的存量问题，验证器比较稳定的失败标识。
正常非零退出且日志采集边界完整时，可把失败转为 `forge.failures.v1` 指纹。
协议使用一个 UTF-8 JSON 对象，版本字段为数字 `1`，`failures` 是包含所有失败标识的数组。

```json
{"version":1,"failures":["upgrade/missing-default","upgrade/old-format"]}
```

- 阶段直接输出协议时，完整的脱敏合并日志应由这一个对象和可选 JSON 空白组成。
- 阶段日志另有进度、堆栈等内容时，用阶段的 `failure_parser` 指向 `purpose: parse` 动作。
  解析器从 stdin 读取完整脱敏日志的原始字节，退出 0 并在 stdout 写协议对象。
  stderr 丢弃。环境提供固定 PATH、`LC_ALL=C` 和 `FORGE_VERIFY_CHECKOUT`，后者在重放时仍指向原日志对应的 checkout。
  凭据和夹具变量由此进程的环境边界排除。
- 引擎去除标识首尾空白，拒绝空值、无效 Unicode、截断和脱敏标记。有效标识逐项做 SHA-256，
  去重排序后留下 1 到 4096 个特征。解析器 stdout 和直接提供指纹的 JSON 各自仍受 4 MiB 上限约束，解析器限时 5 秒。

原始日志输入以字节计。引擎先取 `extensions.verification.repos.<repo>.max_parser_input_mb`，再取
`extensions.verification.max_parser_input_mb`，缺省为 4。两级均接受 1 到 64 的整数，每 MiB 为
1,048,576 字节。到达上限仍可解析，超过上限时整份输入不参与指纹计算，实际阶段失败保留。

现场解析和日志重放均复核策略绑定的脚本和输入，并在启动边界检查实际解析程序。
解析器的裸命令仅在调用环境的绝对 PATH 项中查找，沙箱内的固定 PATH 供启动后的进程使用。
通过别名才能识别的解释器脚本须在 `inputs` 中明确声明。外部解析程序缺失或来源不可信时，
验证器不能复用或发布成功回执。阶段失败时仍保留实际失败结果。
当前发行平台 macOS 使用 `sandbox-exec` 运行单进程解析器。历史实现也包含面向 Linux x64 和 arm64 的 bubblewrap、用户命名空间和 seccomp 路径。
沙箱不可用、解析超时、输出无效或解析器异常退出时，只保留阶段失败事实，指纹缺失。
阶段超时、信号终止或输出边界不完整时，同样缺少可比较的指纹。

```mermaid
flowchart TD
    Run["阶段正常非零退出"] --> Log["见证完整脱敏日志与摘要"]
    Log --> Direct["直接读取结构化日志"]
    Log --> Parse["经受限解析动作转换"]
    Direct --> Hash["校验标识并生成指纹"]
    Parse --> Hash
    Hash --> Replay["申请时核对日志并重放"]
    Replay --> Approval["操作者批准存量基线"]
    Approval --> Compare["重跑并比较失败集合"]
    Compare --> Receipt["核对定向测试并记录引用"]
```

仅在合并主干、最终交付或关账前申请 `bw-`。FAT 中间部署验收和仅提未合并 PR 阶段继续采集实际结果。申请前确认所有改动已提交、工作树干净。
阶段豁免以 `bw-` 标识跟踪。申请时查找当前候选、当前冻结轮和当前策略下实际失败的完整验证回执，
再按官方日志的路径、文件身份、内容摘要和输出边界重算指纹。配置了解析器的阶段必须有原始指纹，
且日志重放要得到相同指纹。正式日志采集、申请时的正式日志重放及可选的 `--baseline-log` 附件各自使用
同一 repo 的有效原始字节上限。正式日志或附件超限会阻止创建 `bw-`。附件只登记摘要，用于匹配的指纹来自正式日志。
操作者在主会话聊天框用单行纯文本单独回复 `批准 <waiver_id>` 时，引擎再次核对任务挂载、候选、冻结轮和适用策略。

使用指纹豁免时，当前失败特征必须是已批准特征的非空子集，并匹配同一任务、repo、分支、阶段、
验证环境和策略。这允许后续提交只剩一部分存量失败。新增失败标识会导致匹配失败。
当前候选与当前冻结轮还须有通过的工具定向测试，且序号早于引用它的完整验证回执。
阶段结果保留实际退出码，并记下豁免、批准和定向测试事件序号。
豁免撤销或之后出现新的定向测试失败，会使引用该豁免的旧完整回执失去效力。

对于没有配置解析器、也没有可复核指纹的阶段，兼容的无指纹豁免按原批准 SHA 和冻结轮精确匹配。
完整回执仍要求通过的定向测试。配置的额外验收证据也可以单独申请豁免，按对应验收类别、SHA 和冻结轮匹配。

**代码路标。** `src/verification-contracts/verification-fingerprint.ts` 校验并生成指纹，
`src/verification-runtime/failure-parser/failure-parser-process.ts` 隔离解析进程，
`src/verification-runtime/receipts/verification-log-evidence.ts` 重放正式日志，
`src/ledger/review/baseline-waivers.ts` 核对豁免和定向测试引用。

## 测试环境清理

- 直接创建且持有主键或句柄的顶层资源、进程，必须通过公开接口或按持有的主键、句柄精确回收并核实清零。异步派生且无公开删除入口的副产物，确认受独占租约或唯一前缀隔离、不污染共享状态且不妨碍后续测试后，在回执显式记录为非阻塞已知派生残余。
- 事前使用独占租约或唯一前缀。禁止为单次验收绕过业务层临时构建全库或全存储反向引用扫描。
- 清理投入不得超过验收本身。现有接口或工具有限尝试未果即停止追加工程。符合条件的派生残余直接记账；直接资源未清零、污染共享状态、阻塞后续测试或无法确认隔离等未决事项一次汇总交操作者裁决。直接资源不得改列派生残余。

## 历史夹具从哪里来

历史升级测试需要精确的旧版本产物。历史分支会移动，宿主机缓存也可能含有同名但内容不同的文件。
v0.12.0 的准备器共管理 41 件归档和构建产物。
`scripts/historical-fixture-releases.ts` 为收录版本固定来源提交及 tar、CLI 包和适用的评审包 SHA-256，
准备脚本另行声明两组仅需归档的输入。Git 提交标识决定取哪棵源树，SHA-256 决定可使用哪些产物字节。

1. 逐件读取缓存中常规文件并计算 SHA-256。匹配的文件直接复用，缺失或内容不符的文件进入补齐流程。
2. 补齐使用私有暂存目录。准备器可复制显式提供的文件，或从固定提交生成 `git archive`。
   需要重建旧版包时，先核对将要解包的 tar，再用 Bun 离线安装锁定依赖并构建旧版。
3. 逐件检查待发布文件是否命中固定摘要，成功文件经重命名进入缓存。
   任何不符会使准备失败，已核对发布的文件可供下次复用，暂存目录在退出时清理。

从项目根运行 `bun scripts/prepare-historical-fixtures.ts --print-args` 可以得到经 shell 引用的参数，
用 `--json` 可以得到清单、参数数组和复用计数。交给 `forge verify --isolated` 的是重复出现的
`--fixture-env NAME=/path/to/workspace/fixtures/archive.tar` 参数。路径由当前准备器生成，适合在运行时传递，
文档、配置和测试断言只需使用产物名称或变量名。

验证器只接受夹具专用命名和可读的常规文件，拒绝重名及最终路径为符号链接的文件。
它将字节复制到本次运行的临时目录，使用只读权限创建副本，并计算实际输入的 SHA-256。
实际启动的阶段从同名环境变量得到临时副本路径。发布回执前复查副本摘要，回执保留 `fixture_sha256`，
临时副本随 checkout 一并清理。这样旧版本包留在候选工作树之外，测试写入也有独立的临时落点。

固定发行摘要由准备器校验，验证器计算的输入摘要则描述本次实际复制的字节。
给同一变量传入另一份普通文件时，验证器会得到新的复用键。夹具是否仍是指定发行物由固定摘要核查。
准备失败时，先查缺少的提交对象、离线依赖或产物摘要。执行失败时，再按阶段日志与回执核对
候选 SHA、当次夹具摘要和实际退出状态。

**代码路标。** `scripts/prepare-historical-fixtures.ts` 生成与构建产物，
`scripts/historical-fixture-cache.ts` 负责校验及发布，`src/verify/isolation/verification-fixtures.ts` 复制与复查运行输入。
`tests/verify/historical-fixtures.test.ts` 和 `tests/verify/failure-fingerprint-waiver.test.ts` 分别覆盖缓存准备与指纹豁免。
