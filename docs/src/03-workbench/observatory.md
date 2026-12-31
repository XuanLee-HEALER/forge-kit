# Observatory 只读架构与实时推送

任务页上同时出现两件事：上一轮评审通过，当前候选还有缺口。
操作者想查看历史报告，再打开规格或子 thread 找出差异。
如果每个页面各自维护一份任务状态，浏览器停留时间越长，越难判断哪个数字还有效。

Observatory 读取工作台已有的数据，把判断需要的材料放在同一个界面。
从全局矩阵发现异常，进入工作台、任务工作流，再按需打开具体证据。
控制动作仍由 CLI 和工作 thread 执行，正式事实由账本及对应的落盘材料持有。

## 只读边界

浏览器可以切换实例、展开树、筛选事件并改变预览方式。这些动作改变页面视图。
HTTP 端只接受 GET，页面没有写账、批准、重跑、修改文件或管理注册的交互入口。
账本读取使用只读连接和读事务，缺库时不会创建，Schema 不兼容时不会迁移。
Git 变更页走本地只读命令，按任务挂载定位 repo 和 checkout，浏览时不会更新分支或联络远端。

会话和成本 GET 可以刷新所读任务已有的审计批次。任务须为 `CLOSED` 或 `HANDED_OFF`，
且摘要为 `partial`、包含 `Turn boundaries are incomplete`，关联 rollout 自捕获后有更新。
同步刷新上限为 250 ms 和 32 MiB。预计超出体积预算或短时限耗尽时，GET 返回原摘要并将候选交给同一发行包的后台 CLI。
后台按工作台和任务去重，成功后下一次读取可见新摘要。遇到锁冲突、输入变化或刷新异常时继续返回原读取结果。
刷新只持久化符合条件的审计批次。UI 服务通过轻量进程入口调用 CLI，账本连接保持只读，服务产物不加载 Shell 解析器或 WASM。

```mermaid
flowchart TD
    CLI["CLI 工作台命令"] -->|登记| Registry["本机实例注册表"]
    CLI -->|按任务流程写入| Ledger["实例账本"]
    Registry -->|解析实例| HTTP["回环 HTTP 服务"]
    Ledger -->|只读事务| Project["任务投影"]
    Local["checkout、文件与会话材料"] -->|受限读取| Project
    Project --> HTTP
    Registry --> Watch["文件观察器"]
    Ledger --> Watch
    Local -->|会话目录信号| Watch
    HTTP -->|GET 快照| Browser["浏览器"]
    Watch -->|SSE 刷新提示| Browser
```

注册表决定访问哪个根，账本绑定查询的任务，文件读取还要检查路径和文件身份。
浏览器只提交实例、任务和该资源允许的选择参数。
同一个实例 ID 的根或注册身份改变后，旧连接与旧快照需要重新绑定。
因此“知道一个路径”和“该路径属于这个任务的可读范围”是两个独立的判断。

## 注册、单实例预览与后台服务

用户级 JSON 注册表保存实例 ID、名称、规范化根目录和登记时间，也记录后台服务的端口及套件信息。
默认位置是 `~/.config/forge-kit/ui-registry.json`，也遵循 `XDG_CONFIG_HOME`。
`FORGE_UI_REGISTRY` 可以指定其他注册表。
同一根再次登记时保留原始 ID，刷新名称和最后见到的时间。
实例目录暂时离线时仍可显示登记信息。

`forge init` 和 `forge sync` 完成各自的安装工作后尝试自动登记。
登记失败会给出提醒，可单独运行 `forge ui register`。
用 `--no-ui-register` 或 `FORGE_UI_DISABLE_REGISTRY=1` 可以跳过自动登记。
`forge ui unregister` 移除登记，`forge ui prune` 只清理由文件系统确认缺失的根。
两条命令都保留工作台文件。

| 启动方式 | 读取范围 | 生命周期 |
| --- | --- | --- |
| `forge ui serve --cwd /path/to/workspace` | 只预览指定工作台，跳过持久注册表 | 前台进程 |
| `forge ui serve` | 同一注册表中的实例，按页面路由选择 | 前台进程 |
| `forge ui install` | 同一注册表中的实例，按页面路由选择 | macOS 当前用户的 LaunchAgent |

单实例预览适合核对一个新根或临时 checkout，不会写入登记。
注册表模式由一个服务进程提供多个实例的视图，每个实例仍使用自己的账本。
LaunchAgent 用固定作业管理本机后台进程，浏览器通常访问 `http://forge.localhost:4318/`，
也可使用 `http://127.0.0.1:4318/`。
`forge ui status` 检查 LaunchAgent 与运行进程，成功探测时还会报告实例数、连接数和内存用量。
卸载 LaunchAgent 会保留登记。

默认端口 `4318` 被占用时，前台服务直接报告错误。
本机可用新端口运行指定实例的预览。

```sh
forge ui serve --cwd /path/to/workspace --port 4319
```

### 两个运行入口与浏览器构建

`bun run build` 分开构建受管 CLI 入口 `dist/cli.js` 和独立服务入口 `dist/ui-server.js`。
CLI 中的服务管理命令解析资源并启动服务入口。工作台安装只管理 CLI bundle，
所以已有 `forge` 命令仍需能定位带有服务及前端资源的套件，才能启动 Observatory。
服务入口由 Bun 运行，直接响应 HTTP 与 SSE。

浏览器入口从 `ui/src/main.tsx` 单独构建为 `dist/ui/app.js`。
界面用 React 19，Base UI 和本地组件提供交互原语，Tailwind CSS 4 在构建时生成 `dist/ui/app.css`。浏览器资产仅含 index.html、app.js、app.css，保持严格 CSP；前端依赖属于 devDependencies。
服务按固定文件名提供 HTML、JS 和 CSS。
服务代码和浏览器依赖各有自己的构建产物，通常的账本命令无需加载前端运行时。

完整构建还用 `mdbook` 和 `mdbook-mermaid` 将设计与架构档案编译到 `dist/docs/`，随套件发行。
运行 `forge ui serve` 后，点顶栏「文档」可在新标签页打开同一地址下的 `/docs/`。
书随套件版本更新，包含本地搜索、字体和 Mermaid 脚本，可以离线浏览，无需登记或选择工作台。
源码中编辑书稿时仍可运行 `bun run docs:serve` 单独预览。

## 四层导航与异步读模型

| 页面 | 首屏查询（均共享全局 SSE） | 可见范围 |
| --- | --- | --- |
| `/` | `/api/home` | 登记实例矩阵、版本、健康、异常数、Hook 信任、运行空间、归档计数和活动任务。 |
| `/w/:id` | `/api/instances/:id/workspace` | 健康摘要、待办、活动任务父子树、仓库及五节点。 |
| `/w/:id/tasks/:taskId` | 同任务 `/workflow` | Spec & Freeze、Phases & Checkpoints、Review、Verify、Ship & Gaps，含仓、冻结轮、评审角色、回执、阻断与审批。 |
| 证据工作区 | 按打开的面板查询 | 变更、Diff、规格和产物、会话与 transcript、原始事件、验链、成本。 |

工作台展开配置才请求 `/blueprint`，查看验证阶段依赖、路径条件、超时、重试、profile、扩展默认或已配置状态、Hook、Doctor、验证卫生及运行空间排行。归档默认折叠，展开后每页 20 项，支持搜索及 CLOSED、CANCELLED、ABANDONED 状态筛选。旧任务链接的 `?tab=overview|sessions|changes|artifacts|cost` 和实例成本路径仍可打开。

默认亮色，顶栏可切换亮暗主题并在本机浏览器记忆选择。面包屑逐层返回，Cmd+K 可在已知实例和任务间跳转。顶栏显示 SSE 连接、快照刷新与陈旧状态。

服务在后台生成完整读模型，首读可返回轻量快照；`freshness.stale`、`refreshing`、`refreshed_at` 说明快照新鲜度和刷新进度。缺证的节点、计数与历史字段显示未知，完整投影刷新后补齐。服务器投影是就绪、继承、评审和健康结果的权威来源。浏览器按实例绑定保存有界快照，撤销或改绑时丢弃旧数据，迟到响应不能覆盖新的查询条件。

## 从账本得到任务投影

总览将 `OPEN` 和 `HANDED_OFF` 放在活动视图，将结束的任务放在归档视图。
页面同时提供需要关注的阻断、规格漂移和交付流程状态。ABANDONED 在归档视图展示已废弃，保留含废弃原因的历史证据并排除于交付统计。
`parent_task_id` 连接任务：同一张表内父任务可见时，直接子任务排在父任务下，
形成可展开的父子树。父任务位于另一张表或被筛选掉时，子任务仍能单独列出。
详情保留父子跳转及子任务的处置摘要，避免把“已关闭”读成“已被父任务接收”。

任务成本从落盘的审计摘要取数。父任务可展开自身与直接子任务，
合计纳入当前统计范围内可用的审计观测，同时显示子任务审计覆盖。
例如三个子任务只有两个有有效摘要，合计应结合 `2 / 3` 的覆盖来读。
吸收、丢弃和待处置说明成果的归属，已发生的审计用量仍按可用观测汇总。
实例成本页可按时间范围查看，并按角色、阶段和模型查看汇总。

任务的验证记录逐项展示实际阶段通过、失败或豁免，以及条件跳过（`no_matching_changes`）
和依赖阻塞（`dependency_failed`，带全部直接阻塞阶段）。继承通过的阶段通过 `reused` 标记区分实际运行，展示原始提交及回执序号（`reused_from_sha`、`reused_from_seq`），缩减阶段由 meta.narrowed_stages 记录，页面将证据核验通过的条目标为「已缩减」，缺少可信证明则显示不可验证。缩减不是一次实跑或继承源；整轮结果仍按有效回执与 readiness 的规则判定。

显式启用 [Phase Checkpoint](../02-engine/phase-checkpoint.md) 的任务详情同步展示当前阶段、历史阶段、签收链有效性及转向历史，包含关闭任务的历史投影。

### 历史证据、活跃资格与关账快照

Observatory 严格区分「活跃任务的实时资格」和「已关闭任务的终态历史」：

- **活跃任务（`OPEN` / `HANDED_OFF`）**：以当前挂载定位实时分支与候选提交，对照当前 `workbench.yaml` 核验门禁并投影证据新鲜度。已清理的推送 checkout 可以沿匹配回执恢复候选，但仍须在本地读到提交。
- **已关闭任务（`CLOSED`）**：不再调用实时 Git、工作树或当前 `workbench.yaml`。
  - **`forge ledger close` 固化了 `gate_snapshot` 时**：详情门禁矩阵、总览和 `evidence_summary` 直接读取 `TASK_CLOSED` 中的关账快照（`passed` / 真实缺口与强关原因），此后删除特性分支、升级验证策略或新增 `prepare` 均不会让历史结果退化；`local` 终点的 `ship` 显示为不适用（不计缺口）。
  - **早于快照机制关闭的存量任务（无快照）**：走极简中性归档兜底（`archived`），省略无依据的门禁矩阵与缺口告警，若有旧强关记录则透出强关原因；下方时间线、评审报告、验证与成本记录仍完整可读。
  - **快照损坏或字段缺失时**：显式标记不可用并保留可读强关信息，绝不回退到实时重算。

| 投影标记 | 含义 |
| --- | --- |
| `fresh` | 活跃任务当前候选已知，该类别适用检查全部通过 |
| `stale` | 活跃任务有历史通过记录，但当前候选资格未全部满足 |
| `none` | 当前资格未全部满足，且缺少可展示的历史通过（仍可能有失败记录） |
| `passed` / `archived` | 已关闭任务的终态：分别对应关账快照已通过，以及无快照的历史归档中性态 |

总览的 doctor 会单独诊断本机程序是否可用。缺少外部工具时，配置诊断会报错，仍可核对已有的验证证据。
投影以验证声明、提交树和实例输入核对策略。LaunchAgent 的 PATH 排序和宿主机外部程序更新不改变验证资格。
只有执行 `forge verify` 时，才按本次工具见证判断能否复用完整回执。

例如活跃任务在 H1 验证通过后本地分支前进到 H2，H1 仍保留在历史通过记录中，而当前资格标记为 `stale` 并显示 H2 的缺口。涉及实际交付，仍以目标候选和正式判定为准。参见[证据模型](../02-engine/ledger-and-evidence.md)。

**代码路标**：`src/ledger/readiness/gate-snapshot.ts`、`src/ledger/readiness/gate-snapshot-capture.ts`、`src/ui/projections/closed-task.ts`、`src/ui/projections/archive-redaction.ts`。

任务工作流的 Verify 区块呈现最新及历史验证回执表，按存在且有效的阶段 `duration_ms` 显示具体毫秒数，并展示阶段诊断；阶段继承、条件跳过、缩减或依赖阻断的新结果若记录为零，则正常显示 `0 ms`。缺字段的旧记录显示空值或破折号，耗时未知。实际阶段存在合法 `non_inherited_reason` 时显示原因标签，`non_inherited_detail` 可选，敏感或非法信息被过滤。缺失诊断的旧记录无标签，不推断失败或归因。归档从原记录读取诊断，不依赖现时仓库或实例配置。标签仅解释为何实跑，参见[实跑阶段为何没有继承](../02-engine/verify-and-fixtures.md#实跑阶段为何没有继承)。

### 深入查看文件和会话

规格与运行产物在任务下分目录展示。
文件树只浏览该任务 `.workbench/specs/<task-id>/` 和 `.workbench/runs/<task-id>/` 范围。
文本预览受大小和编码检查，Markdown 支持源码和渲染视图。
渲染器使用受限节点，省略原始 HTML，内嵌图片只展示替代文本。
图片预览按允许的格式校验实际文件签名和大小，经专用接口返回，SVG 不在支持范围内。
Git 变更页也以文件树定位路径，再读取该文件的差异。
快轨禁区标记按实例的 `forbidden_paths` 匹配，路径和模式统一转为小写。
例如，默认策略会标记 `db/migrations/init.sql`，而 `tests/sample.fixture.sql` 不因后缀被标记。
`forbid_db_rw: true` 拒绝所有 `kind: sql` 执行动作，包括只读脚本，不影响文件标记。
文件标记仅作提示，测试锁单独显示。
策略读取失败时页面给出警告，不能据此判定快轨可执行。

会话树与任务树使用不同的关系。一个任务可以关联多个 Codex 会话，
每个会话还可以由 rollout 元数据连接到父 thread。
活跃任务先从账本事件取会话锚点和任务时间窗，再结合本地 rollout 核对 thread 归属。
多个任务共享同一 thread 时，重叠窗口里的记录无法可靠归属，查询会排除这些记录并提示。
指定会话 ID 读取 transcript 时也会复查成员资格、时间窗和文件身份。

终态任务的会话列表从审计摘要恢复，归档通过 `parent_session_id` 保留可证实的拓扑。
父节点缺失、旧摘要没有父字段或关系成环时，页面只保留可用关系。
历史会话列表可以在原始 rollout 缺失时继续显示。明细仍需存在相应的本地会话文件，且通过同样的归属检查。

结构化 transcript 隐去加密推理记录，只在同一轮次和可归属窗口内，
把适用的隐藏条数标到随后的工具调用或助手消息上。
原始记录视图也只返回固定省略文本，浏览器拿不到密文或原始载荷。
这条规则在服务投影执行，展开卡片或切换视图无法绕过。

## SSE 怎样保持页面可恢复

页面用 GET 获得数据，用全局 `/api/events` 的 SSE 订阅得知哪些查询需要刷新。
服务按实例共享账本观察器，全局订阅观察已登记实例，任务会话面板打开后才建立相应的会话订阅。后台完成投影时发送 `readmodel.updated`，浏览器只刷新相关的可见资源。
注册表、账本文件及 SQLite 伴随文件的变化合并后再读，注册表和账本各使用约 200 毫秒的防抖。
账本观察比较前后基线，发出 `ledger.milestone`、`approval.changed` 或 `instance.health` 等通知。

`src/ui/sessions/observer.ts` 在读取可发现目录前布置文件监听，并核对目录身份。
它过滤无关文件，将同一路径及其子路径的信号合并到 1500 毫秒的窗口。
窗口结束时重新检查任务范围和会话归属，同一会话只转发最新的合格里程碑。
新会话、父会话关系变化或阶段变化可能触发 `session.activity`。
归属失效时清除旧的可重放通知并要求重新取快照。终态任务的静态归档列表不继续监听 rollout。

合并窗口从第一条待处理信号开始计时，后续信号不会反复推迟截止时间。
例如一个工具调用在窗口内产生多次追加写入，页面只需要知道会话进度可能已经改变。
即使每次写入都被监听到，也不能根据通知条数还原工具调用次数。

```mermaid
flowchart TD
    File["会话目录或文件变化"] --> Merge["合并本窗口内的路径"]
    Merge --> Read["重新核对会话归属与最新活动"]
    Read -->|新里程碑| Notice["session.activity"]
    Read -->|归属失效| Reset["snapshot.required"]
    Read -->|没有有效变化| Wait["等待后续信号"]
    Notice --> Refresh["浏览器复查相关查询"]
    Reset --> Refresh
    Open["首次连接或重连成功"] --> Refresh
    Refresh --> Snapshot["GET 当前快照"]
```

断线后，通知能否重放取决于服务端还保留哪些状态。

1. 每个订阅范围在进程内最多保留 128 条通知。若 `Last-Event-ID` 属于当前订阅且仍在窗口内，服务补发其后的通知。
2. 服务重启、最后一个订阅者离开、绑定变化或游标越界，都可能使原窗口不可用。服务用 `snapshot.required` 指示重新读取当前数据。
3. 浏览器的 `EventSource` 在可重连的断开后自动尝试接回。每次连接建立都会触发快照复查，覆盖首次请求与建立订阅之间的间隙。
4. 页面按实例绑定、任务和通知主题选择要刷新的查询。服务以读事务构造账本投影，并复核注册表绑定和已观测输入，避免用旧缓存回答已改变的根或文件。

页面的一次视图可能组合账本事务、Git、归档与会话查询，各自有读取边界。
SSE 的序号和窗口适用于当前服务内存与订阅范围，完整账本顺序仍可查任务事件。
短时间内连续变化可以只反映最后的可见状态，断线期间丢失通知也可从当前快照恢复。

## 证据递进

任务门禁页逐笔展示证据递进的来源与目标 SHA、类别、冻结和策略依据、原始回执、差异与失效原因。OPEN 任务采用当前校验，区分有效已采信、有效未采信及已失效。历史任务使用关账快照或已保存的 ship 见证。只找到递进事件时标明未校验，旧档案无证明时显示无记录。采信状态对应见证时的目标版本。

## 失效与访问范围

一个离线实例不会阻止浏览其他可读实例。先从根路径的全局矩阵检查根目录状态，
再区分账本是否缺失、忙碌或 Schema 不兼容。总览无法读取时，服务可以继续提供自身健康状态。
任务页显示了旧证据时，先核对挂载 SHA 和冻结序号。会话树出现缺口时，
再检查归档摘要、会话锚点及 rollout 是否还在本机。

服务强制绑定 `127.0.0.1`，校验 Host 及存在时的 Origin。
这些约束用于限制本机浏览器入口，HTTP 没有逐用户鉴权。
能够连接本机端口的进程可能读取规格、变更与会话材料。
保持回环访问，禁止把端口通过反向代理、隧道或端口转发暴露到公网。

## 代码路标

- **服务与登记。** `src/ui/service.ts`、`src/instance-registry/registry.ts` 和 `src/instance-registry/auto-register.ts` 管理本机进程与登记。命令入口在 `src/cli/cli-ui.ts`，构建分工见 `scripts/build.ts` 和 `scripts/build-ui.ts`。
- **读取与投影。** `src/ui/http/server.ts` 定义 GET 路由和请求限制，`src/ui/projections/` 处理只读账本、任务关系及证据历史，`src/ui/read-model/` 管理后台任务与快照缓存，`src/ui/http/cost-response.ts` 接入审计成本。
- **文件与会话。** `src/ui/http/artifacts.ts` 和 `src/ui/changes/` 管理文件视图，`src/ui/sessions/` 处理发现、拓扑和 transcript，`src/ledger/archive/summary.ts` 写入归档摘要。
- **实时与前端。** `src/ui/realtime/` 管理账本监听、订阅与重放，`src/ui/sessions/observer.ts` 合并会话信号，`ui/src/realtime.ts` 将通知转为刷新版本，`ui/src/modules/` 渲染各视图。
