# CLI 命令树与常见排障

新 checkout 还没有工作台，维护者已经需要查初始化选项。旧实例卡在迁移中，
维护者也要能读到修复命令的用法。这两个场景对入口提出同一条约束：
**解释命令行不应依赖目标实例处于健康状态。**

另一个约束来自自动化。Hook 从标准输入读载荷，验证器要转交一段完整命令，
账本查询可能在报告缺口后以非零状态结束。把这些入口都当作「执行一段脚本并看退出码」，
会丢掉排障时最有价值的信息。

## 注册一棵树，按动作加载实现

在源码根运行以下命令可以沿同一棵 Commander 命令树逐级查看帮助。
下文用 `forge` 表示已选定的入口。怀疑版本不一致时，先确认当前用的是哪个入口。

```sh
bun run forge --help
bun run forge ledger --help
bun run forge ledger readiness --help
command -v forge
```

`src/bin/cli.ts` 把控制权交给 `runForgeCli`。
根程序注册工作台、测绘、运行时、工具、账本、UI 和 Rex 七组命令，再统一安装参数错误处理。
注册模块提供参数、说明和处理函数。实际工作尽量留到匹配的 action 里动态导入，
这样查安装帮助时无需打开 SQLite，也无需启动 UI 或等待验证器初始化。

```mermaid
flowchart TD
    Args["进程参数"] --> Tree["注册 Commander 命令树"]
    Tree --> Parse["parseAsync 解析参数"]
    Parse --> Help["输出帮助并正常结束"]
    Parse --> Error["按命令约定报告解析错误"]
    Parse --> Match["选中具体动作"]
    Match --> Check["按需定位工作台并检查迁移"]
    Match --> Direct["直接处理指定目标"]
    Check --> Action["加载对应实现并执行"]
    Direct --> Action
    Action --> Result["返回输出和退出状态"]
```

有三处容易在扩展 CLI 时破坏这个约定。

- **帮助路径**。正常显示帮助产生的 Commander 零退出码由入口识别。
  把配置读取、打开数据库或注册服务移到模块顶层，会让无关命令也承担这些副作用。
- **执行前检查**。`ledger` 和顶层 `waiver` 在叶子动作前通过 `preAction` 定位工作台、检查迁移。
  `withLedger` 在动作需要连接时才加载存储实现，并在 `finally` 关闭连接。
  遇到迁移提示，先核对实例与套件来源，不要通过另一个别名尝试跳过检查。
- **参数归属**。定向验证将第一个 `--` 右侧原样交给待执行程序。
  `forge verify --help` 查验证器用法，放在分隔符右侧的 `--help` 则可能真正启动子程序。
  即使子程序返回 0，也要从输出确认选中了预期用例。

解析错误可以通过 `CliParseFailure` 延迟到根入口按命令自己的协议报告。
未在内部处理的异常由进程入口写到 stderr，退出码置为 1。
自动化应分别保存退出状态、stdout 和已脱敏的 stderr，按各命令支持的格式读取结果。
例如，`forge skill status --json` 成功完成查询时退出码为 0，其中 `status: "conflict"`
表示需要处理冲突，自动化应检查该字段后再决定是否安装。`forge skill install` 遇到冲突则报错并非零退出。
查询和安装的 JSON 字段、冲突原因及恢复步骤见[全局技能安装](../00-start/installation.md#可选的-codex-全局技能)。

## 顶层命令地图

根帮助末尾只列部分用法。下表列出常用顶层命令，具体参数以相应层级的 `--help` 为准。

| 职责 | 顶层命令 | 典型用途与边界 | 设计章节 |
| --- | --- | --- | --- |
| 安装 | `init` | 为指定目录安装工作台，先检查已有文件冲突 | [安装计划](../03-workbench/instance-and-sync.md) |
| 安装 | `add-repo` | 登记已有 repo，`--workbench` 指定所属工作台 | [repo card](../03-workbench/living-map.md) |
| 安装 | `skill` | 独立查询、安装全局 `$forge-kit` 技能，无需工作台 | [全局技能](../00-start/installation.md#可选的-codex-全局技能) |
| 安装 | `sync` | 更新受管资产，可用 `--no-ui-register` 跳过自动注册 | [同步边界](../03-workbench/instance-and-sync.md) |
| 开发接力 | `ledger relay <task-id>` | 记录 OPEN 任务进度和各 repo 的 HEAD，供新主会话用 `$ready` 接续 | [Session Relay](../02-engine/parent-child-and-memory.md#session-relay-记录-open-任务的接力点) |
| 诊断 | `doctor` | 检查安装、配置及账本，`--json` 保留结构化问题 | [健康检查](../03-workbench/instance-and-sync.md) |
| 配置 | `instance` | `contract` 查契约，`list` 和 `show` 查有效值，`run` 实际执行阶段 | [实例策略](../03-workbench/instance-and-sync.md) |
| 测绘 | `apply` | 离线扫描，`check` 复核锚点，`status` 查看地图 | [活地图](../03-workbench/living-map.md) |
| 观察 | `rt` | `list` 查绑定，按需看 `status`、`changes`、`logs`、`query`、`metrics` | [扩展边界](../01-architecture/three-layers.md) |
| 观察 | `ui` | 查看注册表、前台预览、管理本机服务 | [Observatory](../03-workbench/observatory.md) |
| 观察 | `rex` | 核对原生集成状态、待审批项和会话归属 | [Rex](../00-start/rex.md) |
| 工程 | `git` | `status` 看工作树，`drift` 分析协作漂移，`sweep` 检查清理候选，`--apply` 会执行清理 | [自举开发](development-and-testing.md) |
| 工程 | `verify` | 执行配置阶段或定向检查，`--plan` 只读预演，核对候选版本与实际结果 | [隔离验证](../02-engine/verify-and-fixtures.md) |
| 交付 | `ledger` | 管理任务、规格、证据、批准与归档 | [账本](../02-engine/ledger-and-evidence.md) |
| 交付 | `waiver` | 与 `ledger waiver` 共用注册逻辑，支持 `create`、`list`、`revoke` | [评审覆盖](../02-engine/review-model.md) |
| 交付 | `ship` | 对批准信封用 `evaluate` 评估资格，`run` 执行交付 | [快轨](../02-engine/delivery-and-ship.md) |
| 凭据 | `dbcred` | 按环境输出数据库凭据，默认只读，输出不得进入工单或日志 | [数据库保护](../02-engine/guard-and-hooks.md) |
| Hook | `cmdfmt` | 从 stdin 摘要命令，`--oneline` 输出单行 | [命令解析](../02-engine/guard-and-hooks.md) |
| Hook | `guard` | 从 stdin 接收工具调用前的检查请求 | [事前拒绝](../02-engine/guard-and-hooks.md) |
| Hook | `ledger-hook` | 处理 Codex 送来的账本事件，手工排障避免重放 | [被动采集](../02-engine/guard-and-hooks.md) |

`rt` 的只读保证取决于适配器、目标和实际凭据。先读 `forge rt list --json`，
再结合目标端实际授予该账号的权限决定是否请求外部数据。

<a id="十一个排障剧本"></a>

## 十二个排障剧本

以下命令假定当前目录是目标工作台，`$TASK`、`$REPO` 分别指已有任务号与登记 repo 名。
根 repo 已登记时 repo 名是 `.`。跨 repo 任务先看全局结果，再逐 repo 缩小范围。

### 1. 明明有通过记录，交付仍报缺项

```sh
forge ledger readiness "$TASK" --json
forge ledger readiness "$TASK" --repo "$REPO" --json
forge ledger memory "$TASK" --json
```

先读 `ready` 和 `missing`。存在缺口时 readiness 退出 1，stdout 仍可能有完整报告。
核对 `bindings` 中的分支、HEAD 和所需评审角色，再看 `freeze_seq`、`required_evidence`
和 `baseline_waivers`。子任务待处置也会阻断父任务，缩到单 repo 仍要处理这类缺口。

`forge ledger readiness --help` 说明了 JSON 中的只读建议。按 `repo` 查 `verification_hints`，
对照 `configured_environment`、`prepare_actions` 和 `touched_dependency_or_build_files`。
`prefer_isolated` 提醒 Root 考虑本次加 `--isolated`，`use_configured` 建议沿用配置，
`configure_prepare_or_confirm_worktree` 则先检查准备需求。已有匹配完整通过回执时该 repo 不再提示。
[验证建议](../02-engine/ledger-and-evidence.md)和 `advisories` 中的 [Diff 切片建议](../02-engine/review-model.md#连续阻断与体积提示)均独立于交付缺口。

逐条回执的 `freshness` 在 memory 中。它用账本记录的 `head_sha` 判断版本绑定，
而 readiness 会重新定位候选。分支刚前进时，两处的版本可能不同。
缺少回执是 `missing`，存在记录但绑定不足是 `stale`，
沿 `reason` 追查版本和范围。`fresh` 仍可能对应失败，必须同时看 `status`。
若检查期间 checkout 发生变化，等候选稳定后重查。只补当前候选缺失的证据，
最后重新检查整项任务；预交付就绪后，还需以远端回执（如 `push-sync` 或 PR 合并结果）确认目标端已接收。

`forge instance contract security --json` 可查看防护边界契约；`forge instance show security default --json` 查询生效全局值，使用仓名查询覆盖结果。配置未知字段、仓名或非法类型时按报错字段修正，Doctor 同样诊断。

多仓任务仅修改 A 仓的承诺时，可使用 `forge ledger amend "$TASK" --scope requirement --repo app --reason "<本次获准的原因>"`。可重复传递 `--repo`；任一仓未挂载或非法会拒绝整次修订，省略则影响全任务评审。若完整模式需迁移规格目录，在该次 requirement 或 invariant amend 加 `--spec-dir <dir>` 声明存在于工作台内的目标；完成修改后由操作者重新确认目标 SSOT，再执行 `forge ledger freeze "$TASK"`。重冻选择的目录必须与确认目标一致。未迁移时沿用当前目录。若重冻拒绝，检查末次相关修订之后的人工确认见证、确认的路径及哈希；仓选择仍要求任务级确认和锁测。可用 `forge ledger amend --help` 查看参数，随后按 `review-plan` 的实际仓和角色缺口增量评审。

计划外整体重写时使用 `forge ledger abandon "$TASK" --reason "<原因>"` 终止旧任务并另开任务。废弃只接受 OPEN 任务；尚有未处置子任务或成果时拒绝。不得手改评审基线 SHA。

新流程登记 blocked 时使用 `review-record --open-issues Q-1,Q-2`，列全未闭合的本角色问题。空值、空项、内部空白或控制字符会拒绝；pass/incomplete 不传此参数。

若 `review-record` 回执触发 `circuit_breaker.triggered: true`，立即停止自动续修，向操作者说明触发原因和代价。只有本轮明确续修授权后，才可按 `forge ledger review-resume --help` 的用法登记恢复，如实填写 `--reason` 并限定授权目标。代理不得自行放行。未修的评审阻断仍须处理，风险接受继续走 `rw-` 人工审批。
如用 `--json` 登记恢复，二次解析回执中的 `payload_json` 字符串，核对挂载、角色、恢复前序号和计数。见 [恢复回执与重试](../02-engine/review-model.md#连续阻断与体积提示)。

已启用阶段的任务也检查 `forge ledger phase status "$TASK" --json` 和 `forge ledger phase list "$TASK" --json`。
签收点可用于增量评审，若 readiness 提示缺少最终全量验证，使用 `forge verify --task "$TASK" --mode all` 并省略 `--stage`，然后重新查询 readiness。
阶段操作完整流程见 [阶段签收](../02-engine/phase-checkpoint.md)，参数见 `forge ledger phase --help` 和各阶段子命令帮助。

### 2. Guard 拒绝看似安全的命令，或报告 fail-closed

```sh
forge doctor . --json
forge git status --json
```

先保留拒绝理由、工具类型和工作目录，核对 repo、分支与策略。
明确命中保护规则时，检查动作、目标和授权是否一致。
遇到参数或目标不确定，逐步核对包装命令中的目录切换和变量来源，先用只读查询确认实际目标。

输入解析失败时检查 Hook 传来的载荷格式。执行异常可在本机按时间查看
`.workbench/ledger/hook-errors.log` 的 `[guard]` 记录。普通策略拒绝可能没有异常日志。
不要把进程成功返回当作允许执行，工具宿主读取的是判定内容。保留保护规则，
在独立夹具中用脱敏输入复现误判，避免在真实工作台重放写操作。

提交主题策略拒绝时，用以下命令核对配置和字段契约。

```sh
forge instance show commit_policy default --json
forge instance contract commit_policy
forge doctor . --json
```

先确认命令实际指向的 repo 和 checkout，再按拒绝反馈修正主题。消息和路径须可静态确定。
例如直接传 `git commit -m 'feat: Add search'`，或先单独将消息写入 checkout 中的文件，再执行 `git commit -F commit-message.txt`。
两个命令示例均需按任务要求追加相应的 pathspec。

### 3. close 后出现 partial 归档警告

```sh
forge ledger show "$TASK" --json
forge ledger cost --task "$TASK" --json
```

先确认任务状态。关账事务提交后才尝试自动归档，警告出现时任务可能已经是 `CLOSED`。
自动归档最多在 stderr 展示前三条警告，到归档 `summary.json` 核对其余缺口。
`partial` 表示有部分可用数据，`no_rollout` 表示找不到会话记录。
用量不完整或定价不可用时，金额可能为 `null`，不能按零计费。

会话来源或目录权限修复后，如已获准替换归档，可用 `forge ledger archive "$TASK"` 重建，
再核对覆盖范围。不要重复关账。`--no-trace` 会移除已有追踪，只适用于明确要求仅保留摘要的情形。

### 4. Observatory 无法连接

```sh
forge ui list --json
forge ui status --json
```

第一条检查当前注册表，第二条仅适用于 macOS 的 LaunchAgent。
探测失败时运行指标可能是 `null`。先核对进程、端口和 URL，再看实例是否在线。
`forge ui open` 默认还会更新注册，且不会代为启动服务。

需要隔离注册表问题时，可在空闲端口运行 `forge ui serve --cwd . --port 4319`，
访问 `http://127.0.0.1:4319/`，检查后停止前台进程。
若单工作台预览正常，核对服务和终端使用的注册表路径，确认后再补登记。
若报告套件资源缺失，检查服务包和静态目录。保持回环监听，禁止向公网转发。

压缩后出现 `[STALE]` 接力提示时，先用 `forge ledger memory <task-id> --json` 核对最新冻结、决定、实时 HEAD 及 `relay.stale_reasons`，再确定后续动作。见 [任务记忆与 Relay](../02-engine/parent-child-and-memory.md) 中的原因格式及实时 HEAD 不可得时的判定边界。压缩后缺少本地约定时，用 `forge doctor . --json` 查估算字节数，并核对 `AGENTS.local.md` 的完整标记对。见 [Hook 的压缩预算](../02-engine/guard-and-hooks.md#压缩恢复预算)。

### 5. 页面能打开，任务却停在旧版本或 doctor 告警

```sh
forge ledger show "$TASK" --json
forge doctor . --json
```

先核对浏览器选择的实例和任务，再比较本地状态。
在浏览器网络面板依次检查 `/api/health`（服务存活）、`/api/events`（SSE 通道）和当前层的快照请求（根路径为 `/api/home`，工作台为 `/workspace`，任务为 `/workflow`，实际数据是否拉取成功），三者需分开定位。
重新加载后若仍有差异，保留请求状态、时间与实例标识，检查账本可读性。

总览的 doctor 只覆盖配置和账本读取。无法确认套件版本会产生 `kit_lock` 警告，
解析配置失败会产生 `configuration` 错误。用工作台级 doctor 继续定位具体文件；
UI 显示 `healthy` 时，受管文件仍可能漂移。不要从浏览器直接改库修正显示。

### 6. core 已修改，工作 thread 仍使用旧规则

```sh
git status --short --branch
git diff -- core/
forge instance show skill apply --json
forge doctor . --json
```

这里以测绘 Skill 为例。先比较源码、有效 Skill 来源和安装副本，再核对
`.workbench/kit-lock.json` 中的套件来源与受管摘要。源码已更新而副本仍符合旧锁，
与副本被直接修改是两种情况。私有覆写也可能有意保留旧行为。

保留本地差异并确认定制归属。需要更新打包入口时先按[自举流程](development-and-testing.md)构建，
再从确认过的套件来源同步，复查有效正文及 reference。不要手改锁中的摘要来消除告警。

### 7. 历史夹具缺失，或准备时 SHA-256 不匹配

```sh
git cat-file -e "$REVISION^{commit}"
shasum -a 256 "$FIXTURE"
```

从失败的环境变量名反查固定版本，将 `REVISION` 设为清单中的提交，
`FIXTURE` 指向待核验的现有文件。分别对照归档、CLI 和评审包的摘要。
缺 Git 对象时先补齐对应历史。若显式提供了同名环境变量，检查它是否指向了另一个版本。

在套件源码根执行 `bun scripts/prepare-historical-fixtures.ts --print-args` 会写入缓存，
复用校验通过的文件并补齐失效项。核对输出参数有没有传给隔离验证。
若重建仍不匹配，保留失败版本和工具链信息，检查固定输入与构建环境。
不要把本次生成值直接写回历史清单。

### 8. 隔离验证找不到依赖

```sh
forge verify --help
forge instance show verification default --json
forge instance contract verification --json
forge doctor . --json
```

1. 从失败日志定位首个报错步骤。若验证阶段直接报模块缺失，检查全局 `prepare` 与 `repos.<repo>.prepare`。
   本版隔离验证根据显式 prepare 执行，空列表会直接运行阶段。同步保留私有配置，旧实例需核对原先依赖的安装步骤。
2. 用 `$apply` 对照项目 CI 拟定准备命令。确认后在 `.workbench/workbench.yaml` 声明
   [准备动作](../03-workbench/instance-and-sync.md)，列出锁文件等固定输入，把动作 ID 按顺序放入有效的 `prepare`。
3. 若失败出现在 `prepare preflight` 或 `prepare <id>`，按动作 ID 核对候选 SHA 的文件、可执行位和工作目录。
   `--offline` 传递 `FORGE_VERIFY_OFFLINE=1`，还要检查动作使用的离线选项和隔离环境可访问的缓存。
4. 核对 `meta.selected_stages`、`meta.skipped_stages` 与实际执行记录。若未选中预期阶段，按对应 repo 的挂载基线、
   候选和 `when_globs` 核对差异。若仓内选择器报告缺少基线而走全量，检查是否为只浅取候选的隔离 checkout。
5. 阶段达到 `timeout_ms` 且日志显示 0 项业务失败时，立即停止相同条件和上限的重试，带实际数据和脱敏日志交操作者裁决。
   其余问题修正后，Root 确认评审已收敛、候选稳定及命令和夹具，由 `executor` 运行完整隔离验证，
   核对选择、退出状态及回执，再查 readiness。

### 9. 主会话未批准基线豁免

先用 `forge ledger waiver list --task "$TASK"` 查询状态。发起基线豁免审批前，确认所有改动已提交，工作树干净。
待审时，在主会话聊天框单独发送 `批准 <bw-id>`。问答卡片包装过的回复只会得到格式提示。
若被拒绝，按[豁免适用条件](../02-engine/review-model.md)核对单据环境、仓库阶段和两份策略摘要。
只有外部工具变化时，检查执行环境和下一次验证的复用键，无需让各进程使用相同的 PATH 来审批。

### 10. 声明输入缺失、禁区命中或阶段证据不足

```sh
forge instance show verification default --json
forge instance list --json
forge doctor . --json
forge verify --task "$TASK" --repo "$REPO" --mode all
```

- Doctor 对已经登记并存在的 Git checkout 检查默认计划和各 profile 的项目动作声明输入，按动作、路径输出 `verification` 警告。验证静态预检则针对选定提交检查计划所需的文件和必需夹具，在获取运行租约与实际准备之前报错。出现 `Missing verification file at selected commit or unreadable input` 时，核对动作的 `cwd`、`inputs`、候选 SHA 和该提交中的普通文件。若缺夹具，按必需环境名补齐并显式传入 `--fixture-env`。确认声明和候选符合实际项目后重新执行。
- `Forbidden verification paths (forbidden_paths)` 表示实际检出命中禁止路径，包括未跟踪或被忽略的内容。按报错确认路径和有效配置，修正源码、检出或准备步骤。检查发生于准备前以及运行或复用前，缩减阶段也须经过检查。检查后更换文件或放宽禁区均改变证据边界。
- 按计划的 `when_globs`、`exclude_globs`、`depends_on`、动作输入和准备动作核对阶段选择。不仅路径命中会触发阶段，因果输入和依赖变化也可能触发。用 `--profile <name>` 运行指定计划，并按 `required_profiles` 分别补齐任务门槛。
- 对照 `executed_count`（本次执行）、`reused_count`（阶段继承）、`skipped_count`（选择条件跳过）。顶层 `reused: true` 是整条回执复用，须回查 `receipt_seq`；`--narrow-stage <stageId=reason>` 只写入 `meta.narrowed_stages`，没有新执行结果，也不能充当继承源。仅有独立有效的原始实跑证据覆盖同计划和因果输入时，缩减才满足就绪。SHA、`policy_sha256`、输入或夹具发生变化时，重新核对证据有效性；缺证则实跑对应阶段。稳定文件见证之间仅 ctimeNs 不同可以接受；单次读取遇到仅 ctimeNs 漂移最多完整重读一次，仍须稳定且其余身份和摘要相同。字节、权限、身份变化或无法验证的文件会阻断发布，按实际文件修复后重跑。此例外仅适用于该类验证文件见证。

见[隔离验证、失败解析与历史夹具](../02-engine/verify-and-fixtures.md)以及[实例配置](../03-workbench/instance-configuration.md)。

### 11. Rex 出现幻影提示或自动拒绝

```sh
forge rex status --json
forge doctor . --json
forge rex pending --json
```

检查 `in_rex`、`managed`、`ask_attemptable`、`ask_available` 与 `reason`。
`REX_BLOCK` 只是环境线索。共享 `codex app-server --managed-daemon` 可能服务多个工作 thread，
因此 daemon 祖先和当前终端的前台 Codex 归属要分别核验。不能用缺少前台身份来推断 daemon，
也不能将拼接的命令行字符串匹配当作 argv 元素或进程归属证明。
按 [Rex 集成](../00-start/rex.md) 的归属边界核对当前会话、工作台及实际终端；
无法证明匹配时，返回本地受支持的问答或主会话审批入口。
`FORGE_REX_ASK=off`（也接受 `0`、`false`）禁用原生问答能力探测，保留其他环境和安装事实；
在设置该变量的进程环境中用 `unset FORGE_REX_ASK` 恢复。Codex 0.180+ 的共享 app-server-daemon 可能忽略窗格的环境变量；单窗格停用时用 `FORGE_REX_ASK=off codex --no-daemon` 启动。
自动拒绝会结束该次尝试，不存在等待中的人工批准；真正的人审应核对审批项及绑定范围。
修正归属或恢复客户端后重新查询状态，再使用正常入口提出该次动作。

若根会话已编号但窗格没有改名，可用 `forge rex sessions --json` 查询会话登记。共享 daemon 下，存活占用、无法确认的状态或身份、多窗格同时活跃，以及登记前后的复验失败都可能使本次改名放弃。核对同工作台候选的前台归属、状态更新时间和现有标签，参照 [会话登记与改名规则](../00-start/rex.md#共享-daemon-下的会话登记与改名) 判断证据是否足以选择唯一目标。

### 12. 共享分支前进或与本任务分叉

先确定任务基线、自己的候选和外部目标，以本地固定 Git 引用分析：

```sh
forge git drift --repo "$REPO" --ours "$OURS" --target "$TARGET" --base "$BASE" --json
forge git drift --repo "$REPO" --ours "$OURS" --target "$TARGET" --task "$TASK" --mode integrate --strict --json
```

默认 forward 要求 ours 是 target 的祖先，基线取 --base 或 --task 对应挂载；失去祖先关系即返回 not_ancestor。integrate 支持有共同祖先的分叉，未指定基线或任务时回退到共同祖先。先确保本地 Git 历史和对象完整、Git 支持 --attr-source 及 merge-tree --write-tree、仓配置无需自定义合并驱动或默认驱动。模拟在临时对象存储中离线进行，不改源仓引用、索引、文件、对象或账本。

三路归责按任务基线到 ours 的改动（`ours_files`）、ours（forward）或共同祖先（integrate）到 target 的外部改动（`theirs_files`），以及 Git 真实三路合并模拟识别的冲突（`conflict_files`）。`overlap_files` 为双方改动的交集且排除冲突，`disjoint_theirs_files` 为外部独立改动；`scoping_context` 给出需要语义定界的路径和双方增删行数（二进制为 null）。

| 裁决 | 后续处理 |
| --- | --- |
| benign_drift | 保留仍符合资格的证据和活动夹具 |
| overlap_needs_scoping | 分析交叠路径、记录语义影响范围 |
| conflict_reverify | 保守重验相关验证阶段 |
| not_ancestor | 路径及阶段清单为空，无法据此确认复用 |

有效分析默认退出 0；--strict 仅 benign_drift 为 0，其余三档为 2。非法输入或分析失败退出 1，应先修复输入、历史或配置问题。affected_stages 和 unaffected_stages 根据冲突与交叠路径在所选验证计划（可用 --profile 指定）中的过滤条件、输入及依赖推断相对影响。当前候选的回执资格须独立核验。

在确定范围后用 [验证预演](../02-engine/verify-and-fixtures.md#验证预演) 与 [doctor 验证健康检查](../03-workbench/instance-configuration.md#共享验证脚手架与健康检查) 排查执行输入、超时和选测问题。预演及漂移裁决均不产生通过证据。

## 代码路标

| 维护问题 | 入口 |
| --- | --- |
| 帮助为何触发了实例读取 | `src/cli/cli.ts`、`src/cli-base/cli-options.ts` 的注册与执行前检查 |
| 参数在哪一侧被消费 | `src/cli/cli-tools.ts` 的验证参数转交、`src/cli/cli-ui.ts` 的服务参数 |
| 连接何时释放，缺口怎样汇总 | `src/cli/ledger/command-context.ts`、`src/cli/ledger/cli-readiness.ts` |
| 关账后警告从哪里来 | `src/ledger/delivery/archive.ts`、`src/ledger/archive/files.ts` |
| 健康探测为何与总览不同 | `src/ui/service.ts`、`src/ui/projections/task-projections.ts` |

## 清理已关闭任务的分支、工作树与运行目录

成功关账的 JSON 回执包含 `sweepable`。以下示例只展示该字段。

```json
{
  "sweepable": {
    "branches": [{ "repo": ".", "branch": "feat/example-task" }],
    "command": "forge git sweep --task example-task"
  }
}
```

`branches` 的每项包含候选的 repo 名称和分支名。`command` 是建议的独立预览命令，空清单时仍会返回。
`branches: []` 可能表示未发现候选，也可能表示关账期间的探测失败。关账结果仍为 `CLOSED`。
运行 `command` 重新预览并核对结果。关账回执只提供候选，实际删除结果记录在 `.workbench/sweep-log.jsonl`。

关账期间只读探测 Git 和 PR。可信的 PR 合并见证可随成功关账一并写入账本，绑定任务挂载的 repo、分支和精确 HEAD。
该见证仅供后续 sweep 使用，readiness 不采纳。关账后生成的清理提示本身只读。

用 `forge git sweep --task <task-id>` 和 `forge ledger prune --heavy-runs --task <task-id>` 并列预览。
核对候选和删除范围，经确认后分别加 `--apply`。可为 sweep 重复声明已关闭任务。
sweep 保留活跃任务占用、保护分支、未合 PR 和脏工作树。Squash 或 Rebase Merge 的分支只有在交付证据能核实当前 tip 时才可清理。
Git 将工作树标为 `prunable` 时，sweep 会跳过该工作树及其分支，省略 `--task` 的 `--apply` 也会保留这些登记。
若需清理过期登记，在对应 repo 单独运行 `git worktree prune --dry-run --verbose`，核对该 repo 的所有候选并确认后，
再单独运行 `git worktree prune --verbose`。登记清理后重新预览 sweep。
重型运行目录清理可重复传入 `--task`，重复 ID 只处理一次。任一 ID 不存在或状态不属于 `CLOSED`、`CANCELLED`、`ABANDONED` 时整批在扫描前拒绝。

省略任务选择时，`forge ledger prune --heavy-runs` 只预览 `CLOSED`、`CANCELLED`、`ABANDONED` 终态任务，不受保留天数限制。确认清单后用
`forge ledger prune --heavy-runs --apply` 执行。该选项与其他 prune 模式互斥。
终态任务缺少运行目录时，`forge ledger prune --heavy-runs` 不会为其列出候选。除 `--active-caches` 外，其他 prune 模式不接受 `--task`。
默认仅启用 manual 触发器，关账不自动执行重型清理。`OPEN`、`HANDED_OFF` 和未知任务均跳过。扫描后任务身份或清理资格发生变化时，执行会停止相应删除。
`forge doctor` 在全部任务的 runs 总量严格超过 `warn_total_mb`（默认 1 GiB）时发出非阻断警告，分别列出最大的五个终态任务和 OPEN 任务（如有），以及实际发现的重型目录样例（如 .git、target、node_modules）。诊断只读，不跟随符号链接，不改变清理资格。仅有 OPEN 任务时也可据此定位占用。
任务运行目录只存日志、报告、回执和轻量校验数据。完整 Git 检出、工作树及重型构建目录放在 /tmp 或 `forge verify --isolated` 管理的临时目录，用后清理。PreToolUse Guard 会拒绝直接以 runs 内路径为创建目标的 `git clone` 和 `git worktree add`。

默认规则下，先把验收报告、日志和轻量回执移到任务运行目录顶层。具有独立 Git 元数据、远端配置和初始克隆 reflog 记录的克隆和 `node_modules` 整体删除，
内部链接只移除链接本身。包含账本已登记评审报告的候选会被保留。普通目录只将 `.bin`、`.raw`、`.dat`、`.tmp`、`.ndarray`、`.npy`、`.parquet` 和 `.arrow` 视为临时数据，未知格式保留。普通临时数据目录至少 256 MiB 且不含报告或回执才会被选中。
含报告的容器会保留，仍会查找深处的克隆和依赖目录。顶层文件（含 `memory.md`）保留。

配置 [`extensions.runs_cleanup`](../03-workbench/instance-and-sync.md#配置任务运行目录清理) 后，`min_dir_mb` 调整普通临时数据目录的门槛。
全局模式适用于所有任务并与挂载仓的模式取并集，有明确仓级门槛时取挂载仓门槛最大值，否则取全局值。
`reclaimable_globs` 也可选中显式缓存，但同时保护嵌套的 memory.md、日志及交接、验收、回执类文件。
显式匹配只是候选资格，活动路径、登记报告、保护模式及删除前复核仍能否决删除。
`extra_globs` 可以选中任意大小的普通文件和子目录，包括顶层文件。只选中 `heap1.json` 时，同级日志和汇总文件保留。
**选中目录会清理其中所有未受保护的内容，包括未登记的报告。** 例如选中 `dist` 并保护 `dist/reports`，会保留这两个目录，清理其余安全子项。

`protect_globs` 命中的文件或整棵目录、顶层 `memory.md` 和账本 `meta.report_path` 登记的证据始终受保护。
清理还会保留读取登记路径所需的中间目录和符号链接，确保重复执行后仍可通过原路径读取证据。
仅由内置规则选中的克隆或 `node_modules` 含保护项时整树保留，其中另由显式规则选中的安全子项仍可清理。
为识别并保护已登记的证据，清理会解析登记路径中的符号链接。扫描候选和执行删除时不会沿符号链接遍历或删除目标。跨设备、不可读取或删除前身份发生变化的条目会阻止整树删除。
如果多个任务 ID 指向同一个物理运行目录（例如卷不区分大小写），`--heavy-runs` 会保留该目录并报告失败。`--runs-only` 和 `--before <days>` 的预览则会成功排除共用物理目录的相关任务，因此足龄任务也可能不在 `candidates` 中。重复清理无法解除目录归属冲突。请先核对任务归属，保存相关证据，再按授权维护流程处理。

### 活跃缓存和生命周期触发器

```sh
forge instance show runs_cleanup default --json
forge ledger prune --active-caches --task "$TASK"
```

`--active-caches` 只针对 OPEN 任务，要求 `allow_active_task_cleanup: true`（默认 false）
以及 manual 触发器，允许重复指定任务 ID。该模式不启用内置重型目录匹配，而是使用
`extra_globs` 和 `reclaimable_globs`；预览后确认才加 `--apply`。
`keep_recent` 默认 1，仅对 OPEN 任务按匹配缓存的最近修改时间为运行父目录组排序，保护最新的指定组数；终态清理不适用。
若未获资格，先查生效策略及返回的 `reason`，无需强行删除。

| `triggers` 值 | 运行时条件 |
| --- | --- |
| `manual`（默认） | 手工选择 heavy-runs 或 active-caches |
| `on_close` | 成功关账后仅处理该任务，可用内置及显式规则 |
| `before_verify`、`size_threshold` | 验证前完整测量一次，严格超过 `warn_total_mb` 才按 reclaimable_globs 自动处理；可处理终态，OPEN 还须显式启用活跃清理 |

自动清理失败只发出安全降级警告；测量不完整时不授权删除。运行输入、验证租约和活动路径
均参与保护判断，删除前再次核对账本、路径身份及活动范围。预览遇到保留项，先检查这些证据
和 `protect_globs`，OPEN 任务还须检查 `keep_recent`；若活动范围不确定，等待相关运行结束后重新预览，
不能仅凭 PID 消失或目录龄期认定安全。

结果中的 `candidates`、`retained`、`deleted`、`failed` 是相对工作台的路径清单。
`estimated_bytes` 和 `deleted_bytes` 分别按逻辑文件长度统计预计及已删除字节，
稀疏文件、共享数据块等会使可用空间变化与该值不同。目录部分删除后会计入实际已删字节，只有完整删除的候选才列入 `deleted`。
若退出非零，先核查 `failed` 所列路径的权限和目录变化。其他候选可能已成功删除，修复后重新预览余项再执行。
