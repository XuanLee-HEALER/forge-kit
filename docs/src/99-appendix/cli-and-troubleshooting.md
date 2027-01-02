# 附录 A：CLI 速查与常见排障

任务出现异常时，应先确定是哪一个命令、工作台和候选提交，再定位参数、业务规则或环境错误。自动化分别保存退出状态、stdout 和脱敏 stderr，以便复现判断并保留实际结果。本附录按常见操作场景提供查询入口。

## 查看命令与参数

```sh
command -v forge
forge --version
forge --help
forge ledger readiness --help
forge verify --help
```

在源码根用 `bun run forge --help` 查看本次 checkout 的命令树。Commander 解析参数后执行动作，帮助无需打开账本。定向验证首个 `--` 后是子程序参数，`--help` 也可能启动子进程。

进程入口将未处理异常写入 stderr 并以 1 退出。部分命令另有结构化结果，例如 `forge skill status --json` 查询成功时退出 0，但 `status: "conflict"` 表示存在冲突。安装遇到冲突则返回非零并保留现有内容。

## 命令地图

| 命令 | 用途 |
| --- | --- |
| `forge init <dir>` | 初始化工作台 |
| `forge add-repo <repo-path>` | 登记现有 repo，可用 `--workbench <dir>` 指定工作台 |
| `forge skill status --json` | 检查全局 Codex skill |
| `forge sync [dir]` | 更新受管资产，`--no-ui-register` 跳过自动登记 |
| `forge doctor [dir] --json` | 检查配置、安装和账本 |
| `forge instance list --json` | 查看实例配置项及来源 |
| `forge instance contract <kind>` | 查看扩展契约 |
| `forge instance show <kind> [id]` | 查询有效配置 |
| `forge instance run <stage-id>` | 执行配置阶段 |
| `forge apply [dir]` | 生成 repo 地图，`check` 验证锚点，`status` 查询地图 |
| `forge rt list --json` | 查询运行时绑定，再按能力使用 `status`、`changes`、`logs`、`query`、`metrics` |
| `forge ui list --json` | 查询本机注册表，`serve` 启动预览 |
| `forge rex status --json` | 查询 Rex 集成状态 |
| `forge ledger relay <task-id> --summary <text> --next <text> --spawn` | 保存接力并在 Rex 派生新会话 |
| `forge rex relay <task-id>` | 消费当前有效接力，可选 `--layout split\|tab`、`--focus` |
| `forge ledger handoff <task-id> --notify-session <target>` | 固定移交见证并定向通知 |
| `forge rex handoff <task-id> --to <target>` | 投递已有移交见证，可选 `--note <text>` |
| `forge git status --json` | 查看任务仓的 Git 状态 |
| `forge git drift` | 分析版本漂移 |
| `forge git sweep` | 预览仓清理，`--apply` 执行 |
| `forge verify` | 运行验证；`--plan` 只读预演 |
| `forge ledger` | 管理任务、规格、评审、证据与交付 |
| `forge waiver` | 与 `ledger waiver` 共用命令逻辑，支持 create、list、revoke |
| `forge ship evaluate` | 评估交付资格，`ship run` 执行交付 |
| `forge dbcred <env>` | 按环境输出数据库凭据，默认只读，凭据输出禁止进入工单和日志 |
| `forge cmdfmt` | 从 stdin 摘要命令 |
| `forge guard`、`forge ledger-hook` | 工具检查与会话事件入口，排障应避免重放写事件 |

运行时权限取决于适配器和目标端实际授予凭据的权限。实例扩展、地图和配置的定位方法见[工作台与配置](../03-control-plane/workbench-and-config.md)。

## 交付显示证据缺口

在目标工作台设置 `TASK` 为任务 ID（例如 `order-filter`）、`REPO` 为登记仓名（根仓用 `.`）。另设 `BRANCH` 为待查挂载分支，按仓与分支选择唯一挂载，逐挂载查询评审计划。

```sh
forge ledger readiness "$TASK" --json
forge ledger readiness "$TASK" --repo "$REPO" --json
forge ledger memory "$TASK" --json
forge ledger review-plan "$TASK" --repo "$REPO" --branch "$BRANCH" --json
```

1. 查看 readiness 的 `ready`、`missing` 和 `bindings`。缺口退出码为 1，stdout 仍可含完整报告。
2. 对照 `freeze_seq`、`required_evidence` 和候选 SHA。memory 的 `freshness` 表示证据绑定情况，`fresh` 仍须结合 `status` 判断通过与否。分支前进后重新确认版本。
3. 查看 `verification_hints` 和 `advisories`。前者给出准备或隔离建议，后者可指出 diff 体积；二者独立于交付缺口。
4. 已启用阶段的任务再查 `forge ledger phase status "$TASK" --json`。局部检查点支持增量评审，但最终全量门槛要求执行 `forge verify --task "$TASK" --mode all`，省略 `--stage`。
5. 补齐缺失的当前候选证据后重新查询整体 readiness；子任务待处置时须先解决，单仓查询仍可能显示这类缺口。

完整模式改承诺后按[规格与冻结](../02-workflow/spec-and-freeze.md)重新确认并冻结。多仓任务用 `forge ledger amend "$TASK" --scope requirement --repo "$REPO" --reason "本次获准的原因"` 限定范围，可重复 `--repo`。非法或未挂载的仓使整次修订失败，省略则影响全任务评审。迁移规格目录时声明 `--spec-dir <dir>`，并核对人工确认的目标和重冻目录。

基线豁免先用 `forge ledger waiver list --task "$TASK"` 查询，发起审批前确认改动已提交、工作树干净。待审时由主会话操作者单独发送 `批准 <bw-id>`，按回执核对仓、阶段和适用策略摘要。

评审回执出现 `circuit_breaker.triggered: true` 时立即停止自动续修。仅在操作者明确授权后登记 `review-resume`，见 `forge ledger review-resume --help` 和[固定版本评审](../02-workflow/review-and-security.md)。

## Guard 拒绝或报告 fail-closed

```sh
forge doctor . --json
forge git status --json
forge instance contract security --json
forge instance show security default --json
```

保留脱敏拒绝理由、工具类型与工作目录，核对实际仓、分支及授权。执行异常可在本机查看 `.workbench/ledger/hook-errors.log` 的 `[guard]` 记录，普通策略拒绝未必有异常日志。允许执行与否须读宿主判定内容，单看退出状态不足。

若提交主题被拒绝，用 `forge instance show commit_policy default --json` 查询有效规则，再检查提交内容和 pathspec。涉及受保护分支、规格锁和生产目标时，按[受控交付与物理护栏](../02-workflow/delivery-and-guard.md)核对批准及目标。

## 关账后出现归档警告

```sh
forge ledger show "$TASK" --json
forge ledger cost --task "$TASK" --json
```

关账事务完成后才尝试自动归档，故有警告时任务可能已是 `CLOSED`。归档 `summary.json` 中的 `partial` 表示数据不完整，`no_rollout` 表示找不到会话记录，费用为 `null` 时表示金额不可用。

修复会话来源后，如获准替换归档，可用 `forge ledger archive "$TASK"` 重建并核对覆盖范围。`--no-trace` 会移除已有追踪，须符合本次留存要求。

## Observatory 无法连接或显示旧状态

```sh
forge ui list --json
forge ui status --json
forge doctor . --json
```

前两条检查注册表和 macOS LaunchAgent。隔离服务问题时在空闲端口运行 `forge ui serve --cwd . --port 4319`，访问 `http://127.0.0.1:4319/`，检查后停止前台进程。`forge ui open` 默认更新注册，但不会代为启动服务。

核对页面实例和任务，在浏览器网络面板检查 `/api/health`、`/api/events` 及当前层快照请求。服务存活、事件到达和快照刷新是不同条件。页面 doctor 只诊断配置和账本读取，遇到安装或受管文件漂移时还需工作台级 doctor。

## 同步后仍用旧规则

```sh
forge instance show skill apply --json
forge doctor . --json
```

核对源码、实际安装版本、生效 skill 的来源及 `.workbench/kit-lock.json`。已有实例可能还用旧版受管副本，私有覆写可改变有效正文。先确认定制归属，再按[自举维护](architecture-and-maintenance.md)和[工作台配置](../03-control-plane/workbench-and-config.md)执行同步。

压缩出现 `[STALE]` 时用 `forge ledger memory "$TASK" --json` 核对 `relay.stale_reasons`、冻结和实时 HEAD。缺少本地约定时查询 doctor 的压缩预算诊断，再核对 `AGENTS.local.md` 标记对。参见[阶段、子任务与记忆](../02-workflow/phases-subtasks-memory.md)。

## 验证依赖或固定夹具缺失

```sh
forge instance show verification default --json
forge instance contract verification --json
forge verify --task "$TASK" --repo "$REPO" --mode all --plan
```

1. 若缺少项目依赖，检查有效 `prepare` 和声明的动作输入。隔离验证按这些动作准备，空列表会直接执行阶段。
2. 若缺少历史夹具，核对报错环境变量与固定摘要。在套件源码根用 `just fixtures-args` 补齐缓存，显式传入 `--fixture-env`。摘要不符时核对 Git 历史、锁文件及构建器，不修改历史常量。
3. 遇到 `Missing verification file at selected commit or unreadable input`，核对动作的 `cwd`、`inputs` 和候选 SHA。遇到 `Forbidden verification paths (forbidden_paths)`，检查候选目录中的跟踪、未跟踪及忽略文件。
4. 对照 `selected_stages`、`skipped_stages` 与 `when_globs`、`exclude_globs`、`depends_on`。不同 profile 有各自的计划和门槛。
5. 检查回执中实际执行、继承和跳过计数。若阶段达到时限且日志显示零项业务失败，停止原样重试，由操作者结合日志裁决调整时限、排查环境或拆分测试。

资源见证见[因果验证与隔离执行](../02-workflow/causal-verification.md)，回执复用条件见[验收体系与增量验收](../02-workflow/incremental-acceptance.md)。预演只用于核对输入与选择结果，不能充当通过回执。

## Rex 归属不明

```sh
forge rex status --json
forge rex pending --json
forge rex sessions --json
```

检查 `in_rex`、`managed`、`ask_attemptable`、`ask_available` 和 `reason`。共享 daemon 下需区分终端前台进程、工作台及 Codex 会话归属，自动拒绝代表该次问答结束。无法证明唯一目标时，回到受支持的本地问答或主会话审批入口。

设置 `FORGE_REX_ASK=off` 可以禁用原生问答能力探测。在 Codex 共享 daemon 下，单窗格需要独立启动时使用 `FORGE_REX_ASK=off codex --no-daemon`，详见 [Rex](../03-control-plane/rex.md)。

## Rex 接力或移交未兑现

先从 JSON 回执区分已提交账本见证和 `spawn`、`notification` 的结果。独立 Rex 命令只读取当前有效见证，可用 `forge ledger memory "$TASK" --json` 核对接力，用 `forge ledger show "$TASK" --json` 核对移交状态，再用 `forge rex sessions --json` 定位同工作台唯一目标。

接力已派生时使用现有会话，结果不确定时先核对可能已创建的窗格，明确未创建才可重试或手工执行 `$ready <task-id>`。移交没有全局去重，重复通知可能再次投递。结果不确定时先检查目标是否已有未提交输入，禁止自动重发、补键或改投。非 Rex 环境可手工交接已验证见证。人工审批内容被拒绝时按原有人工流程办理，不将被拒内容带入手工交接。详见 [Rex 自动接力与定向移交](../03-control-plane/rex.md#自动接力与定向移交)。

## 共享分支发生漂移

```sh
forge git drift --repo "$REPO" --ours "$OURS" --target "$TARGET" --base "$BASE" --json
forge git drift --repo "$REPO" --ours "$OURS" --target "$TARGET" --task "$TASK" --mode integrate --strict --json
```

将 `OURS`、`TARGET`、`BASE` 设为已核实的本地 Git 引用。默认 forward 模式要求 ours 为 target 的祖先；integrate 模式分析拥有共同祖先的分叉。分析需要本地历史和 Git 支持 `--attr-source` 及 `merge-tree --write-tree`。

| 裁决 | 处理 |
| --- | --- |
| `benign_drift` | 核实证据仍有效 |
| `overlap_needs_scoping` | 定界交叠路径的语义影响 |
| `conflict_reverify` | 重验相关阶段 |
| `not_ancestor` | 无法据此确认复用 |

有效分析默认退出 0；`--strict` 只有 benign_drift 为 0，其余三档为 2。非法输入或分析失败退出 1。按[验收章](../02-workflow/incremental-acceptance.md)核对候选回执，漂移结论本身不发布验证证据。

## 清理已结束任务

```sh
forge git sweep --task "$TASK"
forge ledger prune --heavy-runs --task "$TASK"
```

关账后重新预览 `sweepable` 候选。核对分支已合入、工作树归属、保护项和删除范围，确认后分别加 `--apply`。sweep 保留活跃任务、保护分支、未合 PR 和脏工作树；Git 标记为 prunable 的工作树及其分支也会跳过。

heavy-runs 只选择 `CLOSED`、`CANCELLED`、`ABANDONED` 任务。重复 `--task` 可批量选择，任一 ID 无效或不在终态时整批拒绝；省略任务选择则预览所有终态任务。runs 仅存日志、报告、回执和轻量校验数据，完整检出及重型构建应使用受管临时目录。

默认 manual 触发器须手工发起，内置规则选择克隆、node_modules 及至少 256 MiB 的普通临时数据目录。账本登记报告、`protect_globs` 和顶层 memory.md 受保护，内置克隆或依赖目录含保护项时整树保留。**内置克隆、node_modules 及 `extra_globs` 显式选择的目录均可能删除未受保护的报告，预览只列候选路径。** 执行前先将日志、验收报告和轻量回执提取到任务 runs 顶层，核对可读性、登记路径及保护范围后再复查预览与执行。

`--active-caches` 仅处理获配置授权的 OPEN 任务，要求 `allow_active_task_cleanup: true` 且 manual 触发器生效。按 `keep_recent` 保护近期缓存组，具体范围、触发器和门槛见[工作台配置](../03-control-plane/workbench-and-config.md)。

检查清理结果的 `candidates`、`retained`、`deleted`、`failed`，字节数为逻辑文件长度。退出非零时，部分其他候选可能已经删除；重新预览余项后再决定是否继续。
