# 任务账本、Schema 演进与证据模型

一个任务从提交 A 起步。评审看过 B，验证也在 B 通过，修复提交 C 刚刚落盘。
此时问“任务验证过吗”，回答“是”没有错。若把这个答案用来交付 C，就跳过了最后一次修复。

再换一个时序。一个回调已经读到 B，却在写账前被挂起。另一个回调读到 C，先完成了写入。
如果按写入顺序覆盖版本，任务会退回 B，连恢复现场的人也看不见 C。

账本要同时回答三个问题。任务承诺了什么，哪些事实已经发生，哪些事实仍适用于眼前的候选。
这三个问题各有自己的顺序。

- **事件顺序**由任务内的 `seq` 给出。B 的回调恢复后首次入账，取得比 C 更大的序号。
- **版本顺序**由 Git 提交图给出。晚到的 B 仍是 C 的祖先。
- **适用范围**由挂载、冻结周期、证据来源和当前策略共同决定。同一 SHA 也可能需要重验。

## Schema v9 的两种读法

工作台把 SQLite 文件放在 `.workbench/ledger/ledger.sqlite`。
追查历史时从任务沿事件读，定位当前工作时从 repo 和分支反查挂载。
两条路径共享任务标识，读者无须从全部历史重演出每一张工作表。

| 表或索引 | 持有的事实 | 维护时要守住的边界 |
| --- | --- | --- |
| `tasks` | 标题、状态、终点、验证深度、父任务、阻断计数与链尖 | 一个任务只有一个 `tip_hash`，可以跨多个 repo |
| `task_repos` | repo、分支、工作树、起点与已记录版本 | 主键是 `(repo, branch, task_id)`，基线和进度分开保存 |
| `task_blockers` | 任务内逐项打开和关闭的阻断 | 按任务与阻断编号定位，状态变化伴随事件和计数更新 |
| `events` | 任务内有序的事实、来源、可选版本和载荷 | 全局行号 `id` 与任务内序号 `seq` 用途不同 |
| `events_fts` | 任务号、事件类型和载荷的全文索引 | 依赖事件行，插入和删除由触发器同步 |
| `exemptions` | repo 与分支的豁免、理由、可选版本和到期时间 | 没有任务外键，不能据此推断某项评审已通过 |
| `runbooks` | 动作清单、摘要、批准会话与有效期 | `task_id` 可空，不能据此假设一单只涉及一个任务 |
| `task_handoffs`、`releases`、`release_items` | 移交快照、发布批次和逐项 PR 版本 | 预期版本、核验版本与移交见证分别保留 |
| `break_glass`、`break_glass_commands` | 单号、会话、TTL、退出摘要和脱敏命令结果 | 与研发事件分开保存，同一时间最多一张待激活或 ACTIVE 单 |
| `fast_track_envelopes`、`exact_ship_envelopes`、`ship_action_receipts` | 授权边界、精确动作绑定和逐步回执 | 同一精确授权内按动作序号区分认领与确认 |

查找 `reviews` 时有一个容易走错的入口。没有同名业务表。
`forge ledger reviews` 读取评审事实，原生报告以 `EVIDENCE_CAPTURED` 事件的 `review` 载荷登记。
规格状态也从冻结和修订事件恢复。新增一个查询视图，不必为它再造一套可独立改写的历史。

### 从旧账本升级

可写连接先读 `PRAGMA user_version`。已到 9 就返回，较新版本拒绝打开以执行迁移。
需要初始化时（v7/v8 已设 WAL，无需再次设置）配置 WAL 和 `synchronous = NORMAL`，暂时关闭该连接的外键约束，在写事务内再读一次版本。
第二次读取处理两个进程同时发现旧库、其中一个已经完成升级的情况。

1. 低于 4 且已有任务表时，通过中间表复制原有列和 `rowid`，再替换旧表。空库直接建表。
2. 补齐其余表、索引与触发器。父任务列和相关索引沿用旧版本迁移。v8 增加独立应急单和按单归档的命令轨迹。
3. v9 重建任务表，保留原有字段、rowid、父任务外键与索引，扩展终态约束。
4. 运行 `foreign_key_check`，通过后才写版本号。异常使事务回滚，退出路径恢复外键检查。

任务状态列接受 `OPEN`、`HANDED_OFF`、`CLOSED`、`CANCELLED`、`ABANDONED`。
父任务外键只能保证引用存在。能否继续嵌套、谁可接收子任务，由任务入口和[吸收规则](parent-child-and-memory.md)判断。
只读连接跳过初始化和记忆发布器绑定。已有 WAL 中已提交的事实仍须可读；仅当侧文件权限受限且 WAL 为空或不存在，并可证明文件身份稳定时，才允许 immutable 只读回退。非空 WAL 拒绝该回退，以免漏读事实。见 `src/shared/sqlite-readonly.ts`。旧库尚无应急表时，读取返回空应急状态。
应急单只允许 PREPARED → ACTIVE → CLOSED 或 PREPARED → REVOKED。
轨迹在获准的主会话 Shell 执行前绑定单号，返回后按工具事件回填退出码。
无法获取退出码时保留空值，回执不混入研发证据。

## 单机并发下怎样追加一个事实

同一工作台的 CLI、工具回调和验证进程可能同时写账。
如果两个写者都读到序号 17，再各自生成第 18 项，即使唯一约束能挡住冲突，也要重做前面的判定。
`withImmediateTx` 在外层先执行 `BEGIN IMMEDIATE`，取得写事务后再读需要共同决定的状态。

```mermaid
flowchart TD
    A["写者请求事务"] --> B["BEGIN IMMEDIATE"]
    B --> C["核对任务和挂载"]
    C --> D["查任务内的工具调用号"]
    D -->|重复| E["返回原事件"]
    D -->|新增| F["读取上一项序号与摘要"]
    F --> G["追加事件并更新链尖"]
    G --> H["执行依赖新增事件的写入"]
    H --> I["提交事务"]
    E --> I
    H -->|异常| J["回滚并丢弃待发布变更"]
    I --> K["按需发布任务记忆"]
```

连接默认设置 2500 毫秒的 `busy_timeout`，调用方可以覆盖。
WAL 允许读者在自己的快照中继续读取，写者仍需串行进入。等待有上限，调用方要处理锁忙。
这套约定只协调同一数据库内的写入。Git 引用和托管平台不会跟着 SQLite 回滚。

例如 `push-sync` 先查远端，再进入事务复查挂载、checkout 位置、分支存在性、候选和 origin 读地址。
查询期间分支前进，就不能把先前读到的回执挂到新版本。
把远端操作放在事务之外，也缩短了其他写者等待网络响应的时间。

嵌套调用已经在事务内时，内层使用保存点。
失败时回退内层写入，并把待发布的记忆变更截回进入前的长度。
只有最外层提交成功后才发布。缓存写失败不改变已提交操作的返回结果。

### 重试与链尖

带工具调用号的事件按 `(task_id, tool_use_id)` 去重。
追加函数命中旧事件便直接返回，跳过依赖新插入的回调。数据库还有针对非空调用号的唯一索引。
没有调用号的两份相似摘要可以是两次真实执行，不能按文本去重。

每个任务的首项从 `seq = 1` 和 `prev_hash = GENESIS` 开始。
载荷先按键排序生成规范 JSON。计算 SHA-256 时，把前项摘要、任务号、序号、时间、事件类型、
参与者、会话与调用号、repo、分支、提交及载荷原文按固定顺序编码成 JSON 数组。
新事件的 `entry_hash` 同时成为任务的 `tip_hash` 和下一项的 `prev_hash`。

**链尖见证的是一段任务历史。** 在 C 上追加一条裁决，Git 提交不动，链尖会变。
移交时同时保存版本和 Ledger-Tip，接收方才知道交接时已经计入哪些事实。
见证之后可以继续追加获准的事件，旧见证仍指向原来的位置。

校验器在同一个读事务里从首项重算，检查空链、序号断档、前项引用、单项摘要和最终链尖。
否则并发追加可能让校验器用旧事件列表对比新链尖。
表触发器拒绝更新事件，显式清理仍可删除数据。掌握整个数据库写权限的人也可能重建整条链。
独立保存的见证和运行环境的写权限控制各有作用。

## 六类事实如何定位版本

任务先确定 repo 和分支。开单和挂载会检查规范化 repo 路径，拒绝其他 `OPEN` 或 `HANDED_OFF` 任务占用同一分支。
主键保留任务号，使后来使用同名分支的任务仍有各自的历史。
`base_sha` 给出变更起点，`head_sha` 保存账本已知的进度。两列都允许为空。

| 事实 | 绑定依据 | 能回答的问题 |
| --- | --- | --- |
| SSOT 确认 | `SPEC_CONFIRMED` 的主会话、文件路径和摘要 | 首次冻结及完整模式 requirement/invariant 重冻时是否仍为操作者确认的版本 |
| spec | 任务的 `SPEC_FROZEN` 序号、文档摘要与按 repo 登记的测试锁 | 用哪一版承诺解释后续证据 |
| commit | `COMMIT_RECORDED` 的 repo、分支与提交 | 回调确认过哪个本地版本 |
| review | 事件的候选 SHA、报告的起止提交、角色、会话与冻结序号 | 谁审过哪一段变更 |
| verify | 候选 SHA、任务与冻结绑定、环境、阶段结果与策略摘要，完整验证另记执行复用键 | 哪一版在什么条件下执行过 |
| pr | 同步时核对 PR 地址、头提交与状态，合入时再查目标分支 | 平台上的变更是否对应候选，目标是否已接收 |
| push | `pushed_head` 对应候选，`remote_ref` 和 `remote_oid` 保存远端观察 | 哪个远端引用包含该提交 |

规格适用于任务，不能强行为它填上某个 repo 的 HEAD。
其余版本事实需要结合任务下的 `(repo, branch, head_sha)` 解读，其中事件列名是 `sha`。
`tasks.last_verified_sha` 只按 repo 缓存特定工具或回调的 lint、test、build 成功版本。
它缺少分支、完整阶段与冻结信息，不能代替交付判定。

## v0.11.4 引入的单调推进

只等 PR 或 push 同步才更新挂载，开发期间的记忆可能一直显示起点。
此时即使工具刚在 B 验证通过，按账本版本查询也会把 B 当作另一个候选。
v0.11.4 把更新时机提前到可以证明分支进度的本地事实，同时保留远端同步自己的核验路径。

`evidenceHeadAdvance` 要求任务仍为 `OPEN`，且内部写入入口、事实种类、来源与参与者一致。
仅在载荷里填一个来源字段无法取得写入入口的绑定。

| 内部入口 | `source` 与 `actor` | 额外的冻结要求 |
| --- | --- | --- |
| commit | `hook` | 不要求已冻结 |
| review | `subagent` | 当前为 `FROZEN`，写入者携带相同的非空冻结序号 |
| verify | `tool` | 同样核对冻结状态与序号，仅新的默认计划任务级完整通过可推进 |

三者都要求 `pass`、完整的 repo 与分支以及合法对象号。
按任务、规范化 repo 路径和分支必须恰好找到一条挂载，且已有基线。
若记录值已经相同，无须再更新。余下的检查由本地 Git 提交图决定。

```mermaid
flowchart TD
    A["新回执通过来源与冻结检查"] --> B["找到唯一挂载与基线"]
    B --> C["读取本地分支引用 T"]
    C --> D["解析候选 S 和历史提交"]
    D --> E{"基线可沿提交历史前进到 S"}
    E -->|是| F{"旧值为空或可前进到 S"}
    F -->|是| G{"从 S 可前进到 T"}
    G -->|是| H["新事件与挂载进度一起提交"]
    E -->|否| I["保留原版本"]
    F -->|否| I
    G -->|否| I
    D -->|无法证明| I
```

这里的“可前进”包含相等。读取 `refs/heads/<branch>`、解析提交和检查祖先关系时禁用 Git 对象替换。
候选可以落后于当前分支尖端。假设历史是 A → B → C，账本还在 A，分支已到 C。
若写入入口已确认 B 的归属，进度可以先推进到 B，却不能替 C 背书。等 C 入账后再收到 B，进度保持在 C。

祖先判定只约束回执入账时能否推进。评审登记还要求被审终点等于当时的分支 HEAD，完整验证在发布前也会复查 checkout 快照。
若分支改写到另一条历史，旧值并非候选祖先，自动推进就停下。
缺对象、找不到分支、挂载有歧义或冻结周期不符也不会凭时间猜测。
通过其他写入校验的事实仍可留存。真正推进时，事件携带 `head_advance`，插入回调按原挂载键更新且必须命中一行。
重复投递不会重新执行这个更新。这里的单调性限定在可信证据路径，显式同步与[父任务接收](parent-child-and-memory.md)各自核验版本。

## 从记录值回到当前 HEAD

普通 checkout 解析会核对 Git 顶层目录、公共 Git 目录和分支引用。
分支换到另一个工作树后，可以沿 Git 的工作树登记重新定位。
`push` 终点另有清理后的恢复路径。缺少登记 checkout 时要有匹配的推送回执，分支也消失时还要能在本地找到记录的提交。

[Task Memory](parent-child-and-memory.md) 只读账本，按挂载记录值标记事实的新鲜度。
这三个值属于记忆投影，`forge ledger readiness` 另行计算 `ready`、`missing` 列表和 `hasExplicitFailure`。

| 记忆标记 | 判断 | 接手时怎样读 |
| --- | --- | --- |
| `missing` | 没有可展示的对应事实 | 查该项是否执行和登记 |
| `stale` | 有事实但存在绑定或资格缺口 | 结合原因核对版本、挂载代次、冻结、来源或阶段 |
| `fresh` | 未发现该类事实的投影缺口 | 另读结果状态，并以实际候选复核策略和覆盖 |

一份当前版本的失败报告也可以是新鲜的。反过来，Git 已到 C 而账本仍在 B 时，记忆里 B 的成功可以仍然新鲜。
正式判定以传入的候选为准，分开处理以下几条路径。

1. 检查阻断项、待处置子任务、规格状态与磁盘漂移。按目标 repo、分支、实例和终点构造判定上下文。
2. 依序读取挂载变化与候选 SHA 的证据。历史事件缺分支时，仅在当时唯一挂载的分支可确定时推断归属。
3. 按类别应用[冻结序号下限](spec-and-freeze.md)。过滤手填的执行证据，核对[完整验证](verify-and-fixtures.md)的环境、阶段、策略与适用豁免。
4. [评审](review-model.md)单独从基线检查区间覆盖。只查末端 SHA 会丢掉前几轮已经审过的区间。
5. 汇总必需验收项及调用方要求的[终点回执](delivery-and-ship.md)。缺口为空才就绪。明确失败与尚缺材料分别报告。

因此，遇到“刚刚通过却无法关账”，先核对 checkout 的分支和 SHA，再查冻结序号、阶段和评审范围。
若仅缺远端回执，重复执行本地测试不会补齐它。
当前冻结周期内，同仓、同分支、同 HEAD 的 `manual/fail` 会阻断 readiness 和普通关账。
补验后登记同键 `manual/pass` 才能消除该阻断。经操作者明确同意带缺口归档时，使用
`forge ledger close <task-id> --force --reason "<原因>"`。原有 `--force-incomplete` 仍有效，未处置的子任务仍阻断。

若只是运行目录已清理，先查正式事件。`prune --runs-only` 按保留期选择已关闭、已取消或已废弃（`CLOSED`、`CANCELLED`、`ABANDONED`）的任务目录，独立于账本记录。`prune --audit-traces-only` 按相同终态集合及配置的 `ledger.retention_days` 选择过期审计追踪；`prune --before <days>` 还要满足父子任务与发布引用的排除条件。预览不删除，执行前复核资格。运行目录在扫描后发生身份或资格变化时跳过删除。

若大小写不同的任务 ID 指向同一个物理运行目录（例如卷不区分大小写），`prune --runs-only` 和 `prune --before <days>` 会排除相关任务，预览的 `candidates` 中不会列出它们，执行时也会保护共用目录。即使任务已足龄且预览成功，仍可能因这种归属冲突而没有清理候选。先核对目录和任务归属，保存证据，再按授权维护流程处理冲突。

### 证据递进

`forge ledger advance <task-id> --repo <repo> --branch <branch> --from <sha> --to <sha> --kind <kind> --reason <理由>` 在同一 OPEN 任务和挂载内为新版本追加验证证明。`--to` 默认指向当前分支 HEAD。重复 `--kind` 在同一事务内处理，可用 `--check-seq` 核对写入前的任务事件序号。`--kind` 接受 `verify`（完整验证）、`manual`（手工验收）、`fat`（FAT 验收），以及在实例 `required_evidence` 中声明且既有登记入口能绑定精确版本和合格来源的验证证据。独立评审、部署、交付和批准继续走原入口。

来源须为目标版本的严格祖先，任务基线至目标须有全部适用角色的独立评审覆盖，同一有效冻结轮内须有可核对的原始通过回执。完整验证还须核对两端环境、策略摘要和有序阶段的实际执行覆盖。合法跳过可以满足当前候选的就绪判定，缺少实际执行的阶段不能作为递进或子任务吸收的执行覆盖。系统逐跳核对来源、原始回执、冻结轮、策略、差异和写入时的事件快照。命中路径红线或出现相关未解失败时须补实测。上游证明失效会传递到后继。

`advance --json` 返回本次写入的证明数组。成功写入的条目标为 `valid: true`、`accepted: false`。readiness 重新校验证明，只有实际填补对应验证缺口时才标为 `accepted: true`。readiness 保留实测和逐笔递进记录。原始回执仍属于其实测版本。当前实测能够恢复通过时，已失效的递进记录仍可追溯。

### 采信证据的来源

readiness 的 `evidence_sources` 按 repo、分支、候选 `head` 和 `kind` 列出本次实际采信的 `receipt_seq`。
某个 repo 没有实际采信的来源时，`readiness --json` 省略该 repo 的 `evidence_sources`。
`source` 取 `direct`、`advanced`、`child_direct` 或 `child_advanced`，分别对应父任务直接回执、父任务递进、
子任务直接回执和子任务递进。子来源附 `child_id`，递进来源可追溯 `advancement_seq`。
继承的验证含基线豁免时，`waived_stages` 列出阶段、豁免 ID、批准事件序号和定向测试序号。
父任务实测列表保留原有归属，子任务的来源编号指回原账本。

### 验证就绪的证据边界

readiness 分别检查默认全量计划及 `required_profiles` 指定的各命名计划，核对当前 HEAD、冻结轮、水位、环境、`policy_sha256` 与配置阶段选择。
原始实跑结果、阶段继承、条件跳过与明确缩减分别登记。继承以原始通过提交和事件序号为依据；缩减在 `meta.narrowed_stages` 中留痕，只有同计划与因果输入的独立有效原始证据足够时才满足就绪。
最新事件不能替代原始实跑证据，后续相关失败或破损记录可能切断旧通过记录。缺证则取得实跑回执。
跨冻结同 HEAD 的阶段继承须重新核验原始实跑来源，并写入当前冻结轮的新完整回执。具体选择、预检及夹具边界见[隔离验证](verify-and-fixtures.md)。

### readiness 怎样建议验证环境

`forge ledger readiness <task-id> --json` 在顶层返回只读数组 `verification_hints`。
当前 HEAD 已有匹配的完整验证通过回执时，该 repo 静默，即使仍缺评审或交付证据。
每项用 `repo` 标识目标，`configured_environment` 给出配置环境，`prepare_configured` 表示准备列表是否非空，
`prepare_actions` 按执行顺序列出动作 ID。`touched_dependency_or_build_files` 列出
`base_sha..HEAD` 中命中的路径，包括嵌套包的清单、锁文件、`Dockerfile*` 和 `scripts/build*` 等。

| 规则 | 触发条件 | `recommendation` |
| --- | --- | --- |
| 1 | 其余情况，沿用配置 | `use_configured` |
| 2 | `worktree` 命中依赖或构建文件，且已有准备动作 | `prefer_isolated` |
| 3 | 准备列表为空，且环境为 `isolated` 或命中了上述文件 | `configure_prepare_or_confirm_worktree` |

**规则 3 优先。** 例如隔离环境即使只改了文档，准备列表为空也会提示核对项目是否需要准备。
diff 不可读时路径列表同样为空，`reason` 会提示人工检查。建议不改变 `ready` 或 `missing`。
Root 据此核对实际依赖，选定档位、命令、环境和夹具，耗时验证由 `executor` 按指定步骤执行。

`src/cli/ledger/cli-readiness.ts` 按回执筛选候选，`src/ledger/readiness/verification-hint.ts` 读取 diff 并生成建议。

阶段签收、转向与决定作废也由同一账本记录。显式启用后才产生阶段事件及读模型，详见 [阶段签收](phase-checkpoint.md)。

## 代码路标

- **表与连接。** `src/ledger/store.ts` 配置连接，`base/schema.ts` 管迁移和链校验，`base/types.ts` 定义摘要输入。
- **写入。** `src/ledger/task-lifecycle/tasks.ts` 管挂载归属，`base/transactions.ts` 负责追加与发布边界，`evidence/evidence.ts` 联动更新，`delivery-checks/head-progress.ts` 证明进度。
- **读取。** `src/ledger/task-queries/queries.ts` 反查任务，`task-checkout/checkout.ts` 定位 checkout，`memory/memory-evidence.ts` 投影新鲜度，`task-lifecycle/task-runs.ts` 管临时产物。
- **判定。** 从 `src/ledger/readiness/readiness.ts` 进入，沿同目录的 `readiness-context.ts`、`readiness-evidence.ts`、`readiness-gaps.ts` 分别查策略、事实和缺口。

## 评审问题 ID

常规独立评审中，`business` 核对冻结承诺、调用方可观察结果与历史兼容，`quality` 核对实现正确性、失败语义、测试和工程约束。两者均按原始范围核查用户可见改动。独立防护核对由 `extensions.security` 的生效模式或任务实质防护声明决定，启用后由独立只读角色在交付前核查声明边界，裁决须另行留痕。详见[独立交付前防护核对](review-model.md#独立交付前防护核对)。

除强制门槛外，因果输入改变或缺少有效通过证据才实跑受影响部分。Tier 0 为仅文档或配置变更，按实际影响核对；Tier 1 为产品代码零差异且仅改测试、夹具或验证辅助，执行轻量质量评审确认冻结断言和覆盖未弱化，验证受影响部分，并仅继承具有原始有效通过证明且因果输入等采信条件仍满足的产品阶段；Tier 2 为产品代码变化，独立评审及验证受影响的公开契约。各档仍须满足必要评审、冻结及任务级完整验证门槛。见[按实际影响分档](review-model.md#按实际影响分档)。

原生评审的 blocked 事件可在 `meta.open_issues` 记录该角色全部未闭合问题 ID 数组。新流程通过 `review-record --open-issues Q-1,Q-2` 登记，旧事件没有该字段也无需迁移。稳定 ID 用于识别最近两轮同一问题的停滞，具体计数、兼容规则及恢复见[评审模型](review-model.md#连续阻断与体积提示)。

## 运行目录与清理

`forge ledger prune --heavy-runs [--task <task_id>...]` 面向 CLOSED、CANCELLED、ABANDONED 任务中的重型运行目录。
`--active-caches [--task <task_id>...]` 是独立模式，仅对 OPEN 任务且经显式配置允许的缓存进行筛选；默认仅预览，加 `--apply` 才删除；手工模式还须启用 manual 触发规则。
配置位于 `extensions.runs_cleanup`，默认 `allow_active_task_cleanup: false`、`keep_recent: 1`、`triggers: [manual]`。
`reclaimable_globs` 提供候选资格，不能覆盖证据引用、当前任务输入、活动进程或租约及路径身份检查。
`keep_recent` 仅保护 OPEN 任务的最新缓存父组，终态清理（含 `on_close`）不适用。
全局及仓级 glob 合并，见[实例配置与扩展契约](../03-workbench/instance-configuration.md)。

`on_close` 在成功关闭任务后限于该任务；`before_verify` 或 `size_threshold` 在验证前完整测量，超过 `warn_total_mb` 后按策略处理。
测量失败只产生告警；该模式没有独立定时器。
应用清理时，删除前再次核对引用、活动状态和文件身份，变化或无法确定时保留。根据预览显示的保留理由处理，禁止绕过防护。
实现见 `src/ledger/maintenance/heavy-runs.ts`、`runs-lifecycle.ts`、`runs-live.ts`、`runs-reference.ts`
以及 `src/verification-runtime/execution/verification-lease.ts`。

## 废弃任务

使用 `forge ledger abandon <task-id> --reason "<原因>" [--json] [--actor <名称>]` 永久废弃一个 OPEN 任务，无需交付验证。成功后状态为 ABANDONED，规格与测试物理锁立即解除，任务不可重开或继续交付。父任务必须先处置未完成的子任务和未吸收或丢弃的子任务成果。废弃子任务不阻塞父任务。

原因是必填的非空白文本。审计操作者默认为 `agent`，可显式指定 `--actor`，空白值采用默认值。人读和 JSON 模式的成功示例如下（两种模式择一执行）。

```sh
forge ledger abandon demo --reason "Superseded"
# Task demo: ABANDONED
forge ledger abandon demo --reason "Superseded" --json
# 返回更新后的完整任务记录，包含以下字段
# {"task_id":"demo","status":"ABANDONED"}
```

失败时在 stderr 说明原因并以非零退出，不会产生新的废弃事件或任务状态变更。原因缺失或空白时修正输入，子任务未处置时先完成处置再重试。任务不存在时核对 ID；已处于终态或并发竞争失败时用 `forge ledger show <task-id> --json` 核对现状，只有仍为 OPEN 且满足约束的任务可以废弃。

账本保留原始历史及 TASK_ABANDONED 事件中的原因、操作者和时间。默认活跃查询排除废弃任务，可用 `forge ledger show <task-id> --json` 或 `forge ledger query --status ABANDONED --json` 查阅历史。Observatory 历史视图显示已废弃，交付统计不计入废弃任务。
