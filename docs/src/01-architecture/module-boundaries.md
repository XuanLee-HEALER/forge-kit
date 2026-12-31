# 源码四域拓扑与分层依赖红线

本章以 v0.13.33 为基线，面向需要定位行为或选择代码落点的维护者。
在源码 checkout 中，`bun run forge --help` 列出命令入口。
其中 `ledger` 管理任务与证据，`verify` 执行验证，`ui` 管理本地观测服务。
审计归档和成本统计由账本与 UI 消费，根帮助没有独立的 `audit` 一级命令。

## 设计动机

一次验证可能启动耗时进程，任务状态和证据却需要在 SQLite 中维持一致。
UI 会重复读取任务和会话，审计会处理记录并生成长期留存的摘要。
四个领域各自承担不同的读写职责，也有不同的执行时机。
领域代码保留各自的规则，进程入口负责接线，公共底层提供可复用的操作。

### `src` 的分层

`src/bin/cli.ts` 是进程入口，把未处理的异常写入 stderr，并把退出码设为 1。
`src/cli/cli.ts` 由 Commander 组装命令树，命令注册模块承接参数、帮助和错误格式。
例如 `src/cli/cli-tools.ts` 在 `verify` 动作中加载 `src/verify/wb-verify.ts`，
后者才负责选择目标、运行阶段和发布结果。
账本自己的参数适配位于 `src/cli/ledger/`，任务写入和证据规则留在账本领域。

`src/workbench/` 管理工作台定位与配置，`src/workbench-ops/` 管理资产安装与更新。
`src/apply/` 扫描 repo 并构建 repo 地图，`src/rt/` 接入配置的运行时观测。
`src/hooks/` 接收会话事件，`src/guard/` 评估工具调用，`src/ship/` 编排交付。
这些入口和协作模块按各自职责使用账本证据及配置。

`src/git/` 封装 Git 操作，例如解析引用、计算提交范围和比较远端状态。
`src/shared/` 提供路径、文件、摘要、脱敏等公共能力，`src/command-analysis/` 提供 shell 解析。
决定某条提交是否满足任务验收的是领域规则，解析提交或计算摘要的是底层操作。
文件级依赖检查落实本文后述的六条红线，完整的协作关系仍需阅读调用点。

## 模型不变量与四域分工

### `ledger` 维护任务状态和证据

`src/ledger/store.ts` 提供 `Ledger` 门面和 SQLite 连接，`base/schema.ts` 管理表结构与版本。
变更路径通过 `base/transactions.ts` 在事务中追加事件并更新任务链头。
每个任务的事件序号递增，事件摘要绑定上一条摘要和本事件内容。
带有 `tool_use_id` 的写入按任务与工具调用标识去重。
记忆刷新在外层事务提交后触发，已提交的结果独立于刷新的成败。

`spec/` 管冻结、修订、摘要和测试锁，给下游证据提供版本锚点。
`review/` 管评审范围、回执及豁免，`readiness/` 汇总当前版本的证据和缺口。
一份评审回执描述已有证据，就绪判定再按目标版本与覆盖要求评价它。

`delivery/` 管交接、交付审批、执行快照、回执及归档时机。
`absorb/` 处理父子任务的关系、合入证明和证据吸收，保留来源与绑定条件。规格状态按事件回放当前冻结轮的锁测基线，供验证与 readiness 共用。
`memory/` 把已提交的活动投影成供会话接续的材料，`src/cli/ledger/` 把命令参数转为领域操作。
查状态变化从 `task-lifecycle/tasks.ts` 或 `evidence/evidence.ts` 入手，查页面上的状态则沿 UI 投影回到账本。
增量证据的每次评估在 `domain-queries/incremental-evaluation.ts` 中显式建立输入与缓存，`domain-queries/incremental-evidence.ts` 保留原查询入口并组织证据采信；新的评估按当前事实重新判断后续失败等失效条件。

### `ui` 投影账本和本地观测数据

`src/ui/http/` 用 Bun 提供本地 HTTP 服务，承担路由、资源读取和响应边界。
`projections/` 维护账本只读快照与面向页面的数据形状。
例如 `projections/ledger-reader.ts` 以 `readonly: true` 打开已有账本，
在一个同步事务内检查表结构并执行读操作，完成后关闭连接。
HTTP 服务可以查询状态和验证链完整性，任务状态的写入由账本入口负责。

`changes/` 汇总工作区文件变更及补丁，`sessions/` 组织会话关系和记录。
`realtime/` 监听变化并通过 SSE 发出通知，浏览器按通知刷新相应快照。
文件读取、会话解析与通知各有自己的输入和刷新时机，适合分别维护。
浏览器端的公共类型入口 `ui/src/contracts.ts` 继续重导出同一批类型，按领域拆分的定义位于 `ui/src/contracts/artifact-event-session-diff.ts`、`cost-rollup.ts` 和 `task-evidence.ts`，分别维护制品、事件、会话及差异，成本汇总，任务及证据形状。

UI 管理命令另在 `src/ui/cli.ts` 处理服务生命周期及本地注册信息。`src/instance-registry/` 提供实例注册、自动登记与响应脱敏能力，由 UI、Rex 和工作台安装流程按需调用。

### `audit` 把证据整理成归档和成本视图

`src/rollout/` 读取会话记录，`src/ledger/rollout/` 恢复会话关系并识别请求与用量。
`src/ledger/cost/` 处理用量统计、重叠归并和跨任务汇总，供查询和页面复用。
`src/ledger/archive/` 从账本和会话证据生成审计摘要及可选追踪，并处理归档发布、历史格式和清理。
分开这三处，可以单独核对记录解析、计数口径和文件落盘。

任务关闭路径通过 `src/ledger/delivery/archive.ts` 调用审计归档。
归档读取账本证据，使用账本事务辅助函数，并维护归档产物。
成本页通过 `src/ui/http/cost-response.ts` 调用 `src/ledger/cost/`。
任务状态的判定属于账本，成本报告依赖可用归档和会话数据的覆盖情况。

### `verify` 把执行结果绑定到目标版本

`src/verify/wb-verify.ts` 从账本取得执行快照，按配置阶段或指定命令运行验证。
`isolation/` 准备工作树或隔离 checkout，检查目标提交、子模块和夹具条件。
`execution/` 管调度、租约、进程、日志和结果发布。其中 `verification-preparation.ts` 集中只读验证准备，供 `verification-plan.ts` 与 `wb-verify.ts` 共用；预演只输出计划，实跑负责执行和回执发布。
准备被测文件与调度进程各有资源边界，出错时沿对应路径检查实际清理和回执。

`failure-parser/` 按配置解释失败输出，并提取可用于比较的失败指纹。
`receipts/` 定义回执形状、日志证据及复用判定。
是否可以复用取决于当前执行快照、策略和已有证据，执行成功也要经过发布前复核。
`src/verification-contracts/` 保存验证声明、摘要及证据适用性相关契约，`src/verification-runtime/` 负责执行输入的见证、程序身份及进程相关底层操作，供验证入口和相关判断复用。
`execution/verification-run.ts` 在发布时重新检查目标快照和适用豁免，
把任务、repo、提交及规格冻结序号关联到证据。

## 交互图

图中的箭头表示关键调用或数据读取，刻意只画涉及四域的主要路径。
UI 到账本是只读查询，验证到账本既读取执行快照，也会提交证据。
图将账本的交付归档入口与账本证据分成两个节点，便于定位审计协作的两端。

```mermaid
flowchart TD
    Entry["Bun CLI 入口"] --> Commands["Commander 命令注册"]
    Commands --> LedgerCli["账本 CLI"]
    Commands --> Verify["验证执行"]
    Commands --> UiControl["UI 管理动作"]
    LedgerCli --> Ledger["SQLite 账本与证据"]
    LedgerCli --> Close["账本交付归档入口"]
    Verify --> Ledger
    Close --> Audit["审计归档与成本"]
    Audit --> Ledger
    UiControl --> Http["本地 HTTP 服务"]
    Http --> Ledger
    Http --> Audit
    Browser["浏览器界面"] --> Http
```

归档与账本之间有细粒度的双向协作。
账本交付模块调用归档，归档引用账本的事务和类型。
结构检查以实际解析到的文件为节点，因此要沿具体调用检查是否出现文件级回路。

## 边界

### 六条零豁免的直接依赖红线

以下目录都相对 `src/`，红线编号与 `scripts/check-structure.ts` 一致。
规则没有按文件或导入边维护豁免名单。第 4 条保留旧 CLI 路径约束，同时约束迁入 `cli/ledger/` 的参数适配。

| 编号 | 来源 | 禁止直接依赖 | 防止的耦合 |
| --- | --- | --- | --- |
| 1 | `shared/` | 其他源码域 | 公共能力反向携带调用方规则 |
| 2 | `git/` | `ledger/`、`ui/`、`audit/`、`verify/`、`guard/`、`hooks/`、`ship/`、`apply/`、`rt/`、`cli/`、`workbench/`、`workbench-ops/`、`verification-runtime/`、`verification-contracts/`、`workflow/`、`cli-base/`、`assets/`、`rollout/`、`hook-protocol/`、`rex/`、`skill/`、`instance-registry/` | Git 操作依赖任务、界面或配置策略 |
| 3 | `ledger/`、`audit/`、`verify/`、`guard/`、`hooks/`、`ship/`、`apply/`、`rt/`、`git/`、`shared/`、`verification-runtime/`、`verification-contracts/`、`workflow/`、`cli-base/`、`assets/`、`rollout/`、`hook-protocol/`、`command-analysis/`、`workbench/`、`rex/`、`skill/`、`workbench-ops/`、`instance-registry/` | `ui/` | 领域和底层引入 UI 实现 |
| 4 | `ledger/` 中除原 `ledger/cli/` 外的代码 | `ledger/cli/`、`cli/ledger/` | 账本内部反向依赖参数或输出适配 |
| 5 | `ui/` | `ship/`、`guard/`、`apply/`、`ledger/cli/`、`cli/ledger/`、`ledger/delivery/`、`ledger/archive/files.ts`、`ledger/archive/files-staging.ts`、`audit/archive/files.ts`、`audit/archive/files-staging.ts`、`rex/`、`skill/`、`workbench-ops/` | 观测服务直接调用交付、守卫、扫描或上层命令实现 |
| 6 | `instance-registry/` | 除 `workbench/`、`shared/` 和自身外的源码域 | 登记与脱敏能力反向依赖上层流程 |

第 3 条的来源范围允许 `cli/` 接入 UI 管理动作。工作台安装流程和 Rex 查询通过 `instance-registry/` 使用登记能力。
第 5 条允许 `src/ui/projections/` 使用账本门面和只读查询。`src/ledger/` 拥有核心业务表的 SQL，交付、CLI 统计等调用方使用类型化账本接口。
这些调用点仍会经过文件级环检查。

另有 SQL 边界静态检查，在 `src/ledger/` 之外的 `src/` 文件中拒绝可识别的直接 `.db.query()`、`.db.prepare()`、`.db.run()`、`.db.exec()` 调用，覆盖静态属性、字符串下标、可选链和括号形式。doctor 和 sweep 通过类型化账本查询获取验证观测和任务快照，相关查询收在 `src/ledger/domain-queries/task-history.ts` 等领域模块。

### 检查器的实际覆盖

`bun run check` 在 TypeScript 和 Biome 检查之后运行结构检查，也可直接执行
`bun scripts/check-structure.ts`。脚本从运行目录寻找 `src/` 和 `tsconfig.json`。
它使用 TypeScript 的模块解析和实际文件路径建立图，使用目录前缀判断红线。
静态导入、重导出、类型导入、字面量 `import()` 和 `require()` 都可能形成边。
因此改用类型引用、延迟加载或重导出时，仍须核对实际解析到的目标。

六条规则只判定直接边，脚本另用深度优先遍历寻找文件级循环并报告首条闭环。
它不会计算红线的传递可达性，`ui/` 经 `ledger/store.ts` 触及账本内部交付实现的
间接路径就超出第 5 条的直接边判定。
计算得到的模块路径、未被 TypeScript 解析到的导入和扫描范围外的代码也不进入图。
repo 根下的 `ui/src/` 和 `scripts/` 因此需要各自的构建、类型检查或运行测试覆盖。

SQL 检查基于调用表达式的语法，无需推导接收者类型；动态索引、别名等无法据此穷尽，属于静态结构约束，运行时安全边界另由既有控制负责。SQL 正反例及合法包装调用同样由 `tests/workbench/structure-check.test.ts` 覆盖。

脚本另检查目录布局。`src/` 根直属文件和符号链接会被拒绝，`.DS_Store` 除外。
`tests/` 根直属检查只拒绝以 `.test.ts` 结尾的文件或符号链接。
存在布局、循环或红线问题时，脚本输出诊断并返回退出码 1。
`tests/workbench/structure-check.test.ts` 用独立目录夹具核对允许方向、规则诊断及循环。

### CLI 与 UI 的冷启动隔离

`scripts/build.ts` 从 `src/bin/cli.ts` 构建 Bun 目标的 `dist/cli.js`，
并内嵌 shell 解析器和验证用的监督进程、失败解析器脚本。
`kit.toml` 的受管二进制包清单只有 `cli.js`。
从源码生成受管安装包时，可以使用单独的输出目录和 `--cli-only` 跳过 UI 构建。

完整构建由 `scripts/build-ui.ts` 分别从 `src/ui/http/server.ts` 和 `ui/src/main.tsx`
生成 `dist/ui-server.js` 与浏览器的 `dist/ui/app.js`，并写入 `index.html` 和 `app.css`。
HTTP 服务以 Bun 为目标，页面以浏览器为目标，并使用独立的 TypeScript 配置。
服务与页面分别构建，受管 CLI 可在没有这些资源的情况下打印帮助。

`src/cli/cli-ui.ts` 注册完整 UI 帮助树，执行管理动作时才加载 `src/ui/cli.ts`。
`forge ui serve` 查找已构建的服务资源，再以子进程启动 HTTP 服务，仅监听回环地址。
启动普通 CLI、处理 UI 管理动作、运行 HTTP 服务是三个分开的加载时机。
管理动作代码可以随 CLI 分发，HTTP 服务与浏览器资产则使用各自的产物。

浏览器端位于 repo 根的 `ui/`。界面用 TypeScript、React 19，通过浏览器端客户端消费 JSON 快照和 SSE 通知。Tailwind CSS 4 在构建时编译样式，Base UI 提供无样式交互原语，本地组件集中在 `ui/src/components/ui/`。Markdown 和 GFM 由 `mdast` 与 `micromark` 相关库解析。服务端 `src/ui/read-model/` 调度后台投影与快照刷新，浏览器依据返回的新鲜度和绑定决定是否更新当前可见资源。
维护页面时从 `ui/src/main.tsx` 和 `ui/API.md` 跟踪入口与契约，服务侧从 `src/ui/http/` 查起。
