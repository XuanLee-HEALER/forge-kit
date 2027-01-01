# 三层架构（L0 / L1 / L2）与职责边界

假设要给一个 repo 增加兼容性测试。把命令写进通用工作约定，其他项目就会读到无关指令。
把命令藏在验证器里，实例维护者很难知道何时会执行，换一个项目还要发布新版引擎。
只在会话里运行一次，接手者又无法判断这次成功能否用于交付。

forge-kit 把这个需求拆成三个可以独立维护的问题。

- **L0 定义工作约定**。交付前应当验证固定候选，报告必须区分执行结果和证据缺口。
- **L1 选择具体策略**。这个 repo 要运行哪些阶段、依赖哪些输入、在哪种环境中执行。
- **L2 执行和判定**。确定 checkout 版本，运行阶段，记录回执，并在下次查询时检查回执是否仍适用。

三层描述的是职责。一次 CLI 调用可以同时读取 L1 配置、执行 L2 检查，向遵循 L0 的工作 thread 返回结果。
部署时无须为三层分别启动服务。

## 一张图看清所有权

```mermaid
flowchart TD
    Core["L0 工作约定、Skill 与角色"] -->|安装和同步| Managed["实例内的受管副本"]
    Local["L1 私有配置与 Skill 定制"] -->|参与渲染| Managed
    Managed --> Thread["Codex 工作 thread"]
    Human["操作者"] -->|确认承诺与授权| Thread
    Thread -->|调用| Engine["L2 引擎与 CLI"]
    Local -->|repo、阶段与策略| Engine
    Engine -->|选定版本| Checkout["Git checkout"]
    Engine -->|获准动作| Target["交付目标"]
    Target -->|目标侧观测| Engine
    Engine -->|状态与事件| Store["实例 SQLite 账本"]
    Store -->|只读查询| UI["Observatory"]
    Checkout -->|变更视图| UI
```

图中有两条从 L1 出发的路径。模型档位一类配置会影响安装出的角色文件，
验证阶段则参与运行时的策略选择。排障时先区分“安装产物有误”和“本次读取的配置参数有误”：
需要核对 Codex thread 实际读到的生效副本与配置，而不是只翻套件源码。

## L0 如何把工作约定交给 Codex

核心骨架要解决的是跨项目重复出现的判断。什么时候需要人工确认？
谁负责提出反例？修复以后应当复核哪段差异？这些判断包含工程语义，单靠命令退出码难以回答。

根约定提供工作路线，Skill 给出阶段输入、分歧处理和完成条件，角色文件限定受托职责。
以完整模式为例，操作者确认 SSOT 并授权开工后，两个作者分别从同一份输入派生技术规格和测试规格。
两者互不参考对方产物，独立评审再检查方案与用例有没有遗漏承诺。
评审通过且风险边界一致，才具备自动冻结的条件。新分歧仍需操作者裁决。

这条约定有两个不同的执行点。

1. 工作 thread 负责控制上下文和材料分发。每次首次或重新用 `spawn_agent` 派发角色均显式指定 `fork_turns="none"`。
   用 `followup_task` 或 `send_message` 续接同一代理的既有任务。任务书限定共享工作区内的可读材料和文件归属。
2. 引擎记录冻结输入并检查后续证据。它可以检测受保护文件是否被改动，
   而两份方案是否语义独立、需求本身是否正确，仍需独立评审与操作者把关。

轻量模式缩减前置文档，适用于局部单纯、未触及核心不变量或关键契约且主干已有覆盖的变化。
确认后的范围与补充用例写入同一份 `scope.md`。独立实施、测试、评审与完整验证仍然保留。
临时查询和日志分析则可以直接处理，避免给每次读取都附加正式任务状态。

**代码路标**：`core/AGENTS.md`、`core/.agents/skills/`、`core/.codex/agents/`。
读 Skill 时同时看它引用的 reference 判据和角色权限，才能还原完整约定。

## L1 让通用约定落在一个具体工作台

### 安装时划定更新权

首次初始化先补齐缺失的实例文件，再根据配置渲染受管资产。
这个顺序保证首次生成角色定义时，就能使用实例自己的模型档位。
后续同步需要知道哪些内容归套件维护，哪些内容应由实例保留。

| 归属 | 代表性内容 | 维护方式 |
| --- | --- | --- |
| 套件管理 | 安装后的 `AGENTS.md`、Codex Hook 与角色、CLI 包装器 | 通过安装计划生成，升级时核对受管资产 |
| 实例管理 | `AGENTS.local.md`、`.workbench/workbench.yaml`、模型档位和交付策略 | 初次缺失时从模板创建，常规同步保留 |
| 工作产物 | repo card、领域卡、任务 spec、运行材料、账本 | 随项目和任务演进，按各自生命周期维护 |

`.workbench/kit-lock.json` 记录安装来源和受管资产信息。
需要长期改变 Skill 时，应使用实例定制入口，区分前置补充、后置补充和完整覆写。
覆写意味着实例承担后续对照上游变化的责任。直接编辑安装出的副本，会把定制意图混入同步差异。

诊断时可从工作台根运行 `forge instance list --json` 查看配置来源，
再用 `forge instance show skill <id> --json` 核对生效描述与正文，并沿相对路径检查配套的 reference。
自举 repo 中，`core/` 下的源文件和根目录下已安装的副本尤其容易混淆。

**代码路标**：`kit.toml` 声明受管与初始资产，`src/workbench-ops/install-plan.ts` 组合安装计划，
`src/assets/skills.ts` 处理 Skill 来源与 reference。

### 登记 repo 与挂载任务

repo 登记回答“引擎应识别哪些项目”，任务挂载回答“本次交付应核对哪些分支”。
新实例模板中的 `repos` 为空。工作台目录即使已有 Git 历史，也需要显式登记才会成为项目目标。

| 组织方式 | 工作台根 | repo 标识与 repo card | 任务边界 |
| --- | --- | --- | --- |
| 单 repo 同址 | 项目主 checkout | `.` 对应 `.workbench/root-repo.md` | 按根 repo 实际分支和提交核验 |
| 多 repo 并列 | 共同父目录 | 直属 repo 名对应 `.workbench/repos/<repo>.md` | 一个任务可挂载多个 repo，各有自己的基线和 HEAD |

以两个已有主 checkout 为例，在初始化过的工作台中登记它们。

```sh
cd /path/to/workspace
export PATH="$PWD/.workbench/bin:$PATH"
forge add-repo ./client
forge add-repo ./service
```

`add-repo` 接受根或直属子目录中的主 checkout，检查真实路径，并要求 `.git` 为目录。
指向主 repo 的 linked worktree 通常使用 `.git` 文件，不能通过这个入口重复登记。
扫描能发现的项目、可登记的主 checkout 和验证时创建的临时 checkout，三者范围不同。

当一项跨 repo 任务同时修改 `service` 和 `client` 时，两个 repo 共享同一套任务 spec，但各自属于独立的 Git 历史。证据与交付按下面三条规则处理：

- **按 `(repo, branch, head_sha)` 分别锚定候选，不靠分支名代表整体**：分支名只是会移动的指针，即便两边分支同名，各自指向的提交也完全不同；账本为每个挂载 repo 独立记录基线与当前 HEAD。
- **单侧前进局部失效，任务级按木桶汇总**：若只有 `client` 新增提交，需补齐 `client` 新 HEAD 的评审与验证（并核对共享 spec 或集成边界是否受影响），`service` 未变动一侧的证据仍可保留；但任务整体只有在**所有**挂载 repo 都满足条件时才算就绪。
- **交付没有跨 repo 原子性**：远端推送或 PR 合并可能只完成其中一部分（例如 `service` 已合入、`client` 失败），引擎如实保留每个 repo 已取得的回执，不伪造整体成功或自动回滚。

**代码路标**：`src/workbench-ops/repos.ts` 定义登记边界，`src/workbench/locate-repo.ts` 处理 checkout 归属，
`src/ledger/task-lifecycle/tasks.ts` 管理任务关系。

### 选择验证条件

L1 在 `.workbench/workbench.yaml` 的 `extensions.verification` 下给出默认值。
L2 按 repo 从 `repos.<repo>` 逐字段解析 `environment`（环境）、`prepare`（准备动作）、
`stages`（验证阶段）、`required_evidence`（额外验收项）和 `fail_fast`（遇到未豁免失败时早停）。省略的字段继承全局值，显式列表整组替换。
例如 `prepare: []` 清空共享准备步骤，保留共享阶段。`required_evidence` 也可清空，repo 级 `stages` 一旦指定就须非空。

- 默认 `fail_fast: false` 继续独立阶段，`true` 在首次未豁免失败停止；仓级显式 `false` 可覆盖全局 `true`。
- 默认 `worktree` 在干净的任务工作树原地执行，复用本地依赖并跳过 `prepare`。
- `isolated` 用固定 SHA 重建临时干净 checkout，隔离 `HOME`，依次执行 L1 声明的 `prepare`，再运行 `stages`。

项目动作的 `cwd` 映射到候选 checkout，私有适配器在工作台目录执行。
阶段还可声明路径条件、依赖与有界重试；命名 profiles 可拥有独立回执，required_profiles 列出交付必需的额外验证。详见[实例配置与扩展契约](../03-workbench/instance-configuration.md)。
动作、固定 `inputs` 和失败解析规则参与[验证策略摘要](../02-engine/verify-and-fixtures.md)。
即使 SHA 相同，修改私有适配脚本或调整准备顺序也会使原策略失配。

**代码路标**：`src/workbench/instance-verification.ts` 和 `src/workflow/workflow-config.ts`。

## L2 从控制请求得到可复查的事实

### 控制流与数据流

以下只追踪一次验证与后续查询。实线表示发起操作，虚线表示结果或读取的数据。

```mermaid
sequenceDiagram
    participant T as 工作 thread
    participant E as 本地引擎
    participant I as 实例配置
    participant G as Git
    participant V as 验证 checkout
    participant L as 任务账本
    participant O as Observatory
    T->>E: 请求验证指定任务与 repo
    E->>I: 解析环境和有序阶段
    I-->>E: 生效策略
    E->>G: 核对挂载分支与候选
    G-->>E: 固定提交
    E->>V: 在干净 checkout 运行阶段
    V-->>E: 阶段结果与退出状态
    E->>L: 记录绑定候选的验证结果
    E-->>T: 返回本次执行结果
    T->>E: 查询当前就绪条件
    E->>L: 读取冻结状态与相关证据
    L-->>E: 返回历史记录
    E-->>T: 返回当前缺口
    O->>L: 只读查询任务
    L-->>O: 返回投影所需数据
```

验证和查询分开，才能在尚未满足全部交付条件时收集证据。
例如中间环境的观测本身就是最终验收的一部分。如果每次取证前都要求最终条件成立，流程会陷入循环。
反过来，一次验证成功也没有授予合入或发布权限。

### 持久状态和即时判断

实例共享 `.workbench/ledger/ledger.sqlite`。v0.13.33 的账本 Schema 版本为 9。
任务表保留当前状态，挂载表保存 repo 与分支关系，事件按任务排序并链接前一条摘要。
写入相关状态和事件时使用事务，便于并发会话在一致的记录上接续。

`OPEN`、`HANDED_OFF`、`CLOSED`、`CANCELLED`、`ABANDONED` 描述生命周期。
其中 `OPEN` 既可能代表刚开始对齐范围，也可能代表验证已经通过、仍在等交付。
若要回答“还缺什么”，必须带着候选和检查目的计算 readiness。

- **范围**。定位挂载、冻结轮和测试锁，检查未决阻断以及尚待父任务处置的子任务。
- **覆盖**。对照适用评审角色和提交区间，核对验证环境、策略摘要与所需验收项。
- **终点**。在要求检查交付结果时，按目标核对对应证据。获准动作仍要取得目标侧结果。

策略摘要 `policy_sha256` 绑定验证声明、候选提交中的固定文件和实例侧输入。repo 的有效原始解析输入上限偏离缺省值时计入摘要。
主会话 Hook、Observatory 和子任务接收使用同一策略判断，调用进程的 PATH 顺序不影响结果。
`forge verify` 另用 `reuse_key` 核对本次执行工具与夹具。更换外部程序后，
同一 SHA 上原有证据仍可能满足 readiness，再次执行验证则需重跑。

以 H1 到 H2 的修复为例，评审可以沿适用区间核对连续覆盖，
完整验证则要检查每个适用阶段的原始或可继承通过证据、所需 profile 及策略和输入是否匹配。缩减阶段本身不能成为新的通过证据。两者共用版本坐标，判定方式各异。
若外部动作已经发出而本地中断，应先核对目标状态，避免把缺少回执解释为动作从未发生。

**代码路标**：`src/ledger/base/schema.ts`、`src/ledger/base/transactions.ts` 和 `src/ledger/readiness/`。

### 工具调用前后的 Hook 分工

`PreToolUse` 将工具输入交给 Guard。它检查可识别的写入目标、冻结锁和受保护的操作。
Shell 解析失败或无法可靠确定写入目标时直接拒绝；放行仅表示未命中本地拒绝规则，实际权限仍由平台与部署方控制。

`PostToolUse` 根据命令、工作目录和工具结果识别可采集证据。
非 Shell 调用、没有登记 repo 或没有可识别证据时可以提前返回。
涉及 PR 时还要核对远端归属，避免把另一个 repo 的结果记在当前分支。
因此日志中出现命令、Hook 写入事件、正式验证回执满足要求，是三个需要分别核实的事实。

**代码路标**：`core/.codex/hooks.json`、`src/guard/evaluate.ts`、`src/hooks/classify.ts`。

## 只读观测面与非目标

Observatory 通过注册表发现实例，也可以只预览一个工作台。服务从账本、checkout 和会话材料构造视图。后台读模型异步生成投影，轻量快照与完整快照沿用同一权威状态，刷新期间保留可确认绑定的旧数据并标明新鲜度。
浏览器通过 GET 读取快照，借助 SSE 得知哪些内容发生变化。通知允许合并和重复，断线后应重取当前可见快照。全局矩阵、工作台、任务工作流和按需证据形成四层导航。
需要完整事件顺序时回查账本。关闭浏览器不会撤销任务，启动服务也不会替用户执行验证。

这条边界排除了几种容易误判的能力。

- **统一视图不提供跨 repo 原子提交**。每个外部目标有独立结果，部分完成时应保留已核实的回执。
- **工作约定不授予系统权限**。凭据、最小权限、分支保护和必需 CI 仍由运行环境及目标平台落实。
- **本机只读不等于访问隔离**。HTTP 接口没有逐用户鉴权，同机可访问端口的进程也可能读取内容。

下一章从[源码四域拓扑](module-boundaries.md)看这些职责如何落实为可检查的依赖方向。
