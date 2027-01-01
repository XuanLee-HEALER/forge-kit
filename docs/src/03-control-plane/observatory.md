# 11. Observatory 四层观测台与成本归因

Observatory 从本地账本、归档和任务文件构造只读投影，优先展示阻断、审批及最新证据，按需读取工具调用等明细。正式资格由账本领域规则判定。

## 只读边界

实例切换、事件筛选及预览均用 GET，账本使用只读连接和读事务，缺库不创建、Schema 不兼容不迁移。Git 变更页使用本地只读命令，按任务挂载定位仓和 checkout。会话与成本 GET 可按既有条件刷新已结束任务的审计批次，账本、审批和交付由正式 CLI 流程管理。

## 实例登记与本地服务

实例注册表将实例 ID 绑定到规范化工作台目录，默认位于 `~/.config/forge-kit/ui-registry.json`，也支持 `XDG_CONFIG_HOME` 和 `FORGE_UI_REGISTRY`。根目录重复登记沿用 ID，更新名称和最后见到时间。初始化或同步通常自动登记，使用 `--no-ui-register` 或 `FORGE_UI_DISABLE_REGISTRY=1` 可跳过。

自动登记默认避开系统临时目录及其别名，也避开 CI 和测试运行；显式指定 `FORGE_UI_REGISTRY` 可为隔离测试提供自己的注册表。后台读取注册表时在写锁内复查物理缺失才移除记录。符号链接、不确定的访问错误和仍存在的根均保留。

| 启动方式 | 对应视图 |
| --- | --- |
| `forge ui serve --cwd /path/to/workspace` | 单实例预览，跳过持久注册表 |
| `forge ui serve` | 多实例前台服务 |
| `forge ui install` | macOS 当前用户 LaunchAgent 多实例后台服务 |

默认本地端口为 4318，端口占用时可通过 `forge ui serve --port 4319` 选择新端口。`forge ui status` 查看后台服务状态，`forge ui unregister` 解除登记，`forge ui prune` 清理确认缺失的登记。解除登记或清理均保留工作台文件。

服务绑定 `127.0.0.1`，检查 Host、存在时的 Origin 及请求目标，文件查询另核路径和文件身份。HTTP 无逐用户身份认证，本机可访问端口的进程可能读取私有任务材料。避免通过代理、隧道或转发暴露到外网。顶栏 `/docs/` 可以离线打开书籍。

## 四层导航与按需读取

展开全部归档、规格、会话与验证详情会淹没待办并增大查询开销。四层导航共享刷新提示，仅请求可见资源。

```mermaid
flowchart TD
    L0["L0 全局实例矩阵"] --> L1["L1 工作台与配置健康"]
    L1 --> L2["L2 任务五节点管线"]
    L2 --> L3["L3 按需证据抽屉"]
    Ledger["SQLite 账本、Git 与归档"] --> Worker["后台只读物化"]
    Worker --> Snap["快照与新鲜度"]
    Snap --> L0
    Snap --> L1
    Snap --> L2
    Files["受限文件与会话读取"] --> L3
```

### L0 全局实例矩阵

首页 `/` 从 `/api/home` 取得实例矩阵，列出版本、健康状态、异常数、Hook 信任、运行空间、归档计数和活动任务。根目录或注册身份改变时，重新绑定连接及快照。一个实例不可读时仍可查看其他实例的状态。

### L1 工作台与配置健康

工作台 `/w/:id` 提供待办、仓库、活动任务父子树和健康摘要。配置展开后才请求 `/blueprint`，显示验证阶段依赖、路径条件、超时、重试、profile、扩展配置以及 Doctor 和运行空间诊断。归档默认折叠，需要时分页加载，每页 20 项，支持搜索及 CLOSED、CANCELLED、ABANDONED 状态筛选。

活动视图包含 `OPEN` 和 `HANDED_OFF` 任务，ABANDONED 在归档中保留废弃原因并排除于交付统计。同表的父任务和直接子任务组成可展开树，父任务被过滤时子任务仍单列。详情保留子任务处置摘要，关闭状态与吸收结果需要各自核对。

### L2 任务五节点管线

任务路径 `/w/:id/tasks/:taskId` 的 `/workflow` 资源组织五个节点。每个节点链接当前候选的结果、缺口与原始证据。

| 节点 | 可查看内容 |
| --- | --- |
| Spec & Freeze | 规格、冻结状态、仓与修订 |
| Phases & Checkpoints | 当前阶段、历史签收与转向 |
| Review | 角色、版本、评审结果与阻断 |
| Verify | 阶段结果、选择理由与回执 |
| Ship & Gaps | 交付、待审批条目及尚存缺口 |

Verification 的执行阶段表保留实际结果、依赖阻断和继承来源 `reused_from_sha`、`reused_from_seq`，条件跳过等在阶段选择表中显示。有效的 `duration_ms` 以毫秒展示，缺字段显示未知；实跑原因为 `non_inherited_reason`，可附通过校验的 `non_inherited_detail`。据此核对[因果验证](../02-workflow/causal-verification.md)的复用与失效条件。

活跃任务使用当前挂载和候选 SHA 核验实时资格，历史通过随候选变更可能显示 `stale`。关账后读取保存于 `TASK_CLOSED` 的 `gate_snapshot`，后续删除分支或调整实例策略不会改变该关账时点的结果。没有快照的历史任务显示中性 `archived`，快照损坏或缺字段则标记不可用并保留已记录的强关原因。

### L3 按需证据抽屉

打开完整任务证据、变更、规格产物、会话、原始事件、验链或成本面板时，浏览器才请求相应查询。Git Diff 按文件读取；规格和运行材料的文件树仅限该任务 `.workbench/specs/<task-id>/` 和 `.workbench/runs/<task-id>/`。内容预览检查大小、编码和文件身份，Markdown 不执行原始 HTML，图片接口核验格式与实际文件签名。

会话树以 Codex rollout（按行保存的会话事件 JSONL）中的父 thread 关联，而任务树以账本的 `parent_task_id` 关联。活跃任务结合账本锚点、任务时间窗和 rollout 核实会话归属，终态会话列表则从审计摘要恢复。多个任务共享会话且记录窗口重叠时排除无法可靠归属的明细；读取 transcript 时仍检查成员资格、时间窗和文件身份。

## 异步读模型与固定水位

完整投影遍历证据、核对 Git 候选并读取归档。服务保留 SQLite 只读连接，在 worker 中计算并缓存快照。SWR（Stale While Revalidate，即返回仍可使用的旧快照并在后台更新）使操作者能继续查看已知证据，同时清楚其新鲜度。

`LedgerProbe` 保留支持锁的只读连接，使用 SQLite `PRAGMA data_version` 观察该连接中的外部提交变化；查询任务是否仍存在使用任务主键。服务同时检查数据库文件身份、连接代际和固定文件锚点，输入绑定或身份变化时重新建立读连接。固定水位与锚点相对历史事件数为 O(1)，完整物化及请求耗时取决于数据、缓存和负载。

```mermaid
flowchart TD
    Request["请求当前投影"] --> Probe["采样水位与固定锚点"]
    Probe --> Has{"已有可用快照"}
    Has -->|是| Return["立即返回快照和新鲜度"]
    Has -->|否| Initial["首读轻量数据"]
    Probe -->|需更新| Refresh["后台刷新完整模型"]
    Refresh --> Check["复核输入身份与版本"]
    Check -->|有效| Publish["发布新快照和更新通知"]
    Check -->|漂移| Probe
```

快照的 `freshness.stale` 表示数据是否陈旧，`refreshing` 表示后台是否正在计算，`refreshed_at` 是已发布快照的时点。已有有效旧快照时，HTTP 读取可立即返回旧值，即使 Git 查询或完整物化持续数秒。首次没有完整快照时可能返回轻量结果或等待初次投影，缺证字段显示未知；重新绑定的实例不能沿用其他身份的旧快照。

### 性能案例与观测条件

历史隔离夹具中，服务登记了分别含 102 和 1 个归档的两个工作台。对 102 个归档的实例，测试读取一次冷路径，等待完整模型 ready 后再采样 30 次 fresh 热命中，计时包括本地 HTTP 响应和 JSON 解析。源码版本 `2dcba483` 的该次实测如下，单位为毫秒。

| 路径 | 冷读 | 热命中 p50 | p95 | 最大值 |
| --- | ---: | ---: | ---: | ---: |
| 工作台 workspace | 306.68 | 1.02 | 1.49 | 1.58 |
| 活动任务 workflow | 302.37 | 0.82 | 1.17 | 1.32 |

当前基线 `38f9af38` 在 macOS arm64、Bun 1.4.4 下，另以合成工作台（102 个归档、一个活动任务、两个 Git 仓）实测 SWR。同一 workflow 资源已有完整快照，再人为阻塞后台 Git 操作并触发真实刷新，门闩持续 3129 ms。期间 15 次 HTTP 读取均为 200，且 `stale`、`refreshing` 为 true、`refreshed_at` 仍为原时间戳，含读取及 JSON 解析的往返 p50 为 4.25 ms、p95 和最大值为 12.53 ms。

释放门闩后，219.62 ms 内观测到新鲜 workflow 快照，另确认工作台视图出现新写入的任务。秒级后台刷新中毫秒级返回旧快照的条件是绑定有效且已有快照。

人工阻塞和历史冷热数据仅对应本地夹具。自然负载、首屏及跨版本性能需分别测量。固定水位工作量的回归测试在历史事件 100 与 10000 条的数据下另行核对查询计划与采样工作。

## SSE 怎样保持页面可恢复

浏览器通过 GET 获取快照，SSE（Server-Sent Events，服务端向浏览器持续发送的事件流）负责通知哪些数据可能已经变化。服务共享实例账本观察器，后台发布新模型时发送 `readmodel.updated`，浏览器刷新相关可见资源。账本和注册表变化各经过约 200 毫秒防抖，会话目录信号则在 1500 毫秒窗口内合并并重核归属。

每个订阅范围在进程内最多保留 128 条通知，可依据 `Last-Event-ID` 补发窗口内后续事件。重启、最后一个订阅者退出、绑定变化或游标越界可能使窗口不可用，此时 `snapshot.required` 提示重新读取当前数据。首次连接或重连也复查快照，合并短时多次写入，完整事件顺序从账本查询。

## 黑匣子审计：关账后的证据

关账后，账本保留正式决策和回执，审计提取可归属的会话记录。`forge ledger close` 先提交关闭事件，启用归档时再基于已提交的快照生成脱敏追踪与测量摘要。审计发布失败不回滚关账，可在修正目标后运行 `forge ledger archive <task-id>` 补发。

```mermaid
flowchart TD
    Close["提交关账事件"] --> Events["账本快照和会话锚点"]
    Rollout["当前与历史 rollout"] --> Select["核实归属和任务时间窗"]
    Events --> Select
    Select --> Redact["脱敏追踪与用量统计"]
    Redact --> Draft["私有临时目录准备批次"]
    Draft --> Verify["复核账本链头"]
    Verify --> Archive["发布审计文件"]
```

| `.workbench/audit/<task-id>/` | 内容 |
| --- | --- |
| `summary.json` | 机器可读的任务、会话拓扑、用量与覆盖告警 |
| `summary.md` | 人读测量摘要 |
| `trace.jsonl` | 脱敏的用户消息、助手最终答复、工具调用及工具输出摘要，可用 `--no-trace` 省去 |

归档按任务时间窗与会话关系选择记录，识别重复 rollout 和唯一别名，保存可证实的 `parent_session_id`。已归档的会话树能够在原始 rollout 移动或删除后继续显示。追踪省略加密推理内容及无法归属的明细，清理敏感工具参数，单条工具输出摘要最多 2048 个 UTF-8 字节；这些材料仍应按私有文件管理。

`complete` 表示已取得匹配会话且没有覆盖警告，`partial` 表示存在覆盖缺口，`no_rollout` 表示没有可用匹配会话。回合尚未结束时保留 `partial` 和回合边界告警，关联 rollout 自捕获后更新且相应输入可核验时，`CLOSED` 或 `HANDED_OFF` 的此类摘要可以尝试刷新。HTTP 入口同步预算为 250 ms 和 32 MiB，预计超出或短时限耗尽时交给后台刷新并先返回旧摘要。失败时保留原批次。

## 多角色成本归因

审计从可归属的请求级 token 用量增量计量，校验累计读数关系、去除重复或镜像，并从可核实的累计计数差分恢复区间。横跨任务边界且无法分解的增量列为覆盖缺口，未知值保留 `null`。活动总时长取有效回合区间的并集，避免重复累计并行会话的重叠时间。

| 维度 | 归因依据 |
| --- | --- |
| 角色 | 会话角色元数据与账本线索，无法确认时归入 `other` |
| 阶段 | 冻结、评审、验证、批准的时间窗，结合子代理角色及已知工具调用；无法判断时归入 `unclassified` |
| 模型 | 请求实际使用的模型，缺失时保留未知模型用量 |

Observatory 实例成本页按时间范围、角色、阶段和模型汇总。父任务可展开自己的用量和直接子任务的用量，总计取可验证记录的去重并集，显示子任务审计覆盖。成本包括吸收和丢弃子任务的可归属用量，三项子任务仅两项有摘要时，覆盖为 `2 / 3`。

费用属于依据可识别模型和用量估算的成本，`billing_usage_incomplete` 标记计费相关缺口，与整体 `archive_status` 分开。可用 `forge ledger cost <task-id>` 查询任务摘要与估算，结合阶段、角色及返工记录定位消耗。费用和 token 数的可信程度取决于归档观测覆盖。

## 代码路标

- 实例登记、清理与回环路由：`src/instance-registry/registry.ts`、`auto-register.ts`、`src/ui/http/server.ts`、`validation.ts`。
- 异步快照：`src/ui/read-model/anchors.ts`、`model.ts`、`worker.ts`、`scheduler.ts`；只读水位见 `src/ui/projections/ledger-probe.ts`，夹具见 `tests/ui/read-invariants.test.ts`、`tests/ui/live-read-model/perf-stage.ts`。
- 审计与归因：`src/ledger/archive/files.ts`、`summary.ts`、`src/ledger/cost/cost.ts`、`cost-overlap.ts`、`cost-rollup.ts`。
