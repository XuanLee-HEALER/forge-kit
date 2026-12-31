# 本地构建、自举开发与测试编排

修改命令实现后，源码入口已经返回新结果，工作台里输入的 `forge` 却可能仍在运行上次安装的包。
同一次开发中，单个实时推送用例也可能稳定通过，放进整套测试就偶尔收不到帧。
前一个问题要核对产物与安装来源，后一个要核对调度边界和等待条件。

v0.13.32 的开发流程将源码执行、构建产物、实例安装和候选验证分开。
本地快检确认当前工作树的变化，隔离 checkout 确认固定提交可以按声明的条件重建并通过验证。
测试套件在这两种环境中使用同一套两阶段调度，以减少重型任务与实时用例之间的资源竞争。

## 源码入口、构建产物与安装副本

准备 macOS（Darwin）、Git、Bun >= 1.4.4、just 和 Codex，在 forge-kit 源码 checkout 的根目录安装锁定依赖并查看公开入口。
完整构建需要 `mdbook` 和 `mdbook-mermaid`，按 PATH、`$CARGO_HOME/bin`、`~/.cargo/bin` 的顺序查找。

```sh
just setup
just forge --help
just check
just build
```

根包采用严格模式 TypeScript 和 ES modules，`bun.lock` 固定依赖解析。
`bun run forge` 通过 Bun 运行 `src/bin/cli.ts`，适合修改后快速核对帮助、参数与退出状态。
完整构建将 CLI 和 Observatory 服务分别打包，并生成浏览器资产与书的静态文件。浏览器用 Bun.build 打包 React 19，在构建时编译 Tailwind CSS 4；Base UI 和前端依赖只属于 devDependencies。便携发行不增加 node_modules，dist/ui/ 仅含 index.html、app.js、app.css。

| 入口或产物 | 运行方式与职责 |
| --- | --- |
| `bin/forge` | 在源码 checkout 优先运行 `src/bin/cli.ts`。安装包没有该源码时运行 `dist/cli.js` |
| `dist/cli.js` | Bun 目标的命令入口，内嵌 shell 解析器、验证监督脚本与失败解析脚本 |
| `dist/ui-server.js` | 从 `src/ui/http/server.ts` 构建的 Observatory HTTP 服务 |
| `dist/ui/` | 从 `ui/src/main.tsx` 和样式源构建的 `app.js`、`app.css`，以及 `index.html` |
| `dist/docs/` | 从 `docs/` 编译并随完整套件分发的离线书，包括章节、搜索索引和本地资源 |
| `.workbench/bin/forge` | 工作台包装器，执行同目录下安装的 `cli.js` |

升级默认工程规则或版本时，完整构建后从同一源码 checkout 实测两个公开入口。

```sh
./bin/forge --version
bun dist/cli.js --version
./bin/forge instance show engineering default --json
bun dist/cli.js instance show engineering default --json
```

核对两个入口的实际退出状态、版本及生效规则。v0.13.32 的版本应一致，默认七条工程不变量从同一 Core Markdown 参考派生，六条内置偏好继续适用。查询在有实例扩展时还会反映有效配置。工作台内已安装的副本按同步流程更新。

```mermaid
flowchart TD
    Shell["套件 bin/forge"] -->|源码 checkout| Source["CLI 源码入口"]
    Shell -->|已打包发行| Cli["dist/cli.js"]
    Source -->|完整构建| Cli
    ServiceSource["HTTP 服务与浏览器源码"] -->|完整构建| Service["dist/ui-server.js"]
    ServiceSource -->|完整构建| Web["dist/ui 浏览器资产"]
    Service -->|提供静态文件| Web
    Source -->|同步时临时构建| Managed["工作台内的 cli.js"]
    Cli -->|从发行包同步| Managed
    Instance["工作台 bin 包装器"] --> Managed
```

`kit.toml` 的受管包清单只列 `cli.js`。从源码执行同步时，安装计划在临时目录以
`--cli-only` 重新打包 CLI，跳过 UI 和文档构建并清理临时目录。
此时源码 checkout 的 `dist/` 保持原样。从已打包的发行目录同步时，安装计划读取发行目录内的 CLI 包。

便携发行包的安装与升级见[安装、升级与卸载](../00-start/installation.md)。
源码升级后先在新版本源码中安装依赖并完整重建，以刷新发行目录的 `dist/`，再用该版本的
`./bin/forge sync` 同步指定工作台。单独重建只能刷新构建产物，工作台的 CLI 副本由同步更新。
Observatory 服务、网页资产和书留在套件发行目录，工作台通过安装来源定位它们。
因此 UI 开发要安排完整构建，确认启动时解析到的就是本次构建所在的发行目录。

运行 `forge ui serve` 后，从顶栏「文档」或 `/docs/` 离线浏览，运行端无需安装构建工具。
编辑书稿时将两项工具加入 PATH，可用 `just docs-serve` 单独预览，或用 `just docs-build` 输出到 `docs/book/`。

**代码路标**见 `scripts/build.ts`、`scripts/build-ui.ts`、`scripts/build-docs.ts`、`bin/forge`、`kit.toml`、
`src/workbench-ops/install-plan.ts` 和 `src/ui/resources.ts`。

## 自举时划清源文件和实例的归属

forge-kit 可以用自身的工作台流程维护源码。此时，同一 checkout 里可同时看到 `core/AGENTS.md`
和根目录的 `AGENTS.md`，也可能看到两份 Skill 文件。先按改动意图区分归属。

- 跨实例通用的约定、Skill 和角色改在 `core/`。同步按安装计划生成实例根下的受管副本。
- `templates/` 提供新实例的起始文件。已有实例的 `AGENTS.local.md` 记录本地工作约定，
  `.workbench/workbench.yaml` 声明 repo 和验证阶段，模型档位和交付策略由各自的私有配置维护。
- 测试安装、同步和 UI 时使用隔离的工作台。私有配置、正在运行的工作 thread 以及注册表
  都可能改变观察结果，测试应从显式输入创建这些条件。

例如，要检查某项核心约定改动如何渲染，可在套件源码根执行以下命令。
示例目标指向专用的空目录，后续同步沿用同一个实例。

```sh
workspace=/path/to/workspace
./bin/forge init "$workspace" --no-ui-register
./bin/forge sync "$workspace" --no-ui-register
"$workspace/.workbench/bin/forge" --help
```

同步后核对受管文件和安装锁，再从实例入口核对生效配置。
`AGENTS.local.md` 与相应私有配置在初始化时缺失才创建，常规同步保留现有内容。
更多来源选择、同步冲突与 Skill 定制见[实例配置、Sync 同步与 Skill 定制](../03-workbench/instance-and-sync.md)。

测试尚未提交的改动时，源码入口和本地构建可以直接使用当前文件。
需要确认自举候选时，则由实例选择已声明的阶段，在固定提交的干净 checkout 中运行检查、测试和构建。
适用的离线依赖与历史夹具要通过显式入口提供。这样可以分辨实际运行的版本，以及是否依赖了
开发 checkout 里的旧产物、个人配置或未提交文件。验证回执如何绑定候选见
[隔离验证、失败解析与历史夹具](../02-engine/verify-and-fixtures.md)。

### 从定向测试到完整验证

涉及外部 CLI、Daemon、OS、数据库或外部 API 协议时，按 [Live Contract First](../02-engine/spec-and-freeze.md#独立派生与自动冻结) 先在已确认 SSOT 和授权范围内只读探测真实运行时。两位规格作者共同读取脱敏事实，验收阶段从真实入口非交互实测并记录退出或响应状态、实际输出及证据位置；无法实测则注明缺证。状态机、账本、权限、计费和双模式能力优先选择适用的差分对拍或不变量、状态序列属性测试，覆盖关键状态组合及失败恢复。预演与实跑可比较共同的阶段判定，保留求证和发布回执的副作用差异。

开发和修补期间运行定向或受影响的自测。`verify` 和 `feature` 两个 Skill 采用相同分工。
Root 查 `forge ledger readiness "$TASK" --repo "$REPO" --json`，结合 `verification_hints`、
CI 入口和缓存决定档位、命令、环境及夹具。默认 `worktree` 复用已有依赖。若锁文件发生变化，
先核对 `prepare_actions` 能否从空目录准备依赖，再决定是否加 `--isolated`。

全套测试、构建或隔离 checkout 等耗时验证交给 `executor`。首次或重新派发任一角色均用 `spawn_agent` 显式设置 `fork_turns="none"`。只有续接同一代理的既有任务时才使用 `followup_task` 或 `send_message`。
独立评审收敛、至少主要阻断清零且候选 SHA 稳定后，直接运行完整 `forge verify`。
新提交导致旧回执失效时，停止旧轮并重新核对评审范围。
Root 按预计量级给 `wait_agent` 单次充足上限（如 600–1200 秒），由原生消息唤醒。
执行者仅在完成、阻塞需裁决或异常止损时结构化回报结果和证据位置。
失败时带回阶段、退出状态和脱敏日志。额外安装依赖、切换环境、变更档位、修改配置或放宽检查由 Root 裁决。
阶段达到时限且日志显示 0 项业务失败时，按[验证止损规则](../02-engine/verify-and-fixtures.md#阶段执行回执与失效)提交证据，由操作者裁决。

升级后隔离运行缺依赖时，先查项目是否声明了准备动作。
历史夹具准备器负责旧版产物，当前项目的依赖由 L1 单独配置，详见[升级排障](cli-and-troubleshooting.md)。

## 静态检查与提交边界

Slice Commit 按单主题组织实现和测试。每个切片可编译、相关自测通过后立即提交，返工按问题域分组。提交前核对状态、逐文件暂存并带 pathspec 提交，避免积攒到整项任务完成。grill 预计超过约 40–50 个文件或净增约 4,000–5,000 行时，主动建议顺序可交付的任务或子里程碑。

Thin Orchestrator 把预计超过约 40 行的日志、diff、检索或排查交给 scanner、analyst 或 executor。主控只收最多 15 行结构化摘要与路径，压缩后按需读短段落。严格契约的长程任务须设检查点和停机条件。完成独立阶段或累计多次压缩时，按 [Session Relay](../02-engine/parent-child-and-memory.md#session-relay-记录-open-任务的接力点) 登记并接续。

开发及返工期按影响范围运行 `just test-affected` 或定向单测，并运行 `just check`。评审收敛且候选稳定后执行一次任务级完整验证；同一候选不另跑重复全量单测。版本一致性由 `scripts/check-version.ts` 核对 `package.json` 与 `kit.toml`，当前发布断言通过 `tests/helpers/current-version.ts` 读取动态版本，旧版历史夹具的固定版本继续保持。

`just check` 通过 `bun run check` 依次执行根工程 TypeScript 检查、UI TypeScript 检查、Biome 检查、源码结构检查和版本一致性检查。
`biome.json` 约束纳入范围的 TypeScript、TSX 与 JSON，排除了生成物、依赖和实例目录。
结构检查按 TypeScript 的解析方式建立 `src/` 的文件图，核对目录布局、直接依赖红线与循环。此外检查 `src/ledger/` 以外源码的直接 `.db.query()`、`.db.prepare()`、`.db.run()`、`.db.exec()` 调用（包括可静态识别的属性及下标形式），促使调用方使用类型化领域查询。此检查以语法为依据，运行时仍依靠接口与存储所有权。正反例见 `tests/workbench/structure-check.test.ts`，doctor 与 sweep 的查询回归分别见 `tests/instance/verification-hygiene.test.ts` 和 `tests/workbench/git-sweep.test.ts`。
规则和覆盖范围见[源码四域拓扑与分层依赖红线](../01-architecture/module-boundaries.md)。

依赖安装的 `prepare` 脚本尝试把 repo 的 Hook 路径设为 `.githooks`。
启用后，`pre-commit` 将暂存的 `.ts`、`.json` 和索引中的 `biome.json`
读入临时目录运行 Biome。只暂存文件的一部分时，Hook 看到的是本次提交包含的字节。
失败时按提示修正工作文件，复核后暂存预期改动。整 repo 类型检查、依赖图与测试仍有各自的运行入口。

## 受影响测试

`bun run test:affected` 可作为仓内开发入口，也可由配置的验证阶段调用。
Core 只提供 Git 变更清单。仓内选择器扫描 TS/TSX 静态导入与重导出，沿逆向依赖查找直接和传递影响，
再加入实际变更的测试及 CLI、子进程等隐式依赖的目录映射。删除与重命名的旧路径参与分析。
`src/bin/` 和 `src/cli/` 的变更都选中 `tests/cli/`，`src/apply/` 的变更选中 `tests/apply/`。`src/rex/`、`src/hooks/`、`src/audit/` 的变更分别覆盖对应的 Rex、Hook、审计测试，`src/skill/` 的变更覆盖全局 Skill 管理的实际消费者（含便携包测试）。
映射递归覆盖各目录，跨目录变更取并集。

选择器汇总直接测试文件、领域映射和显式文件映射。局部文件映射命中时加入该条目指定的测试，并将条目的源路径从静态追踪根移除；修改 `scripts/test-affected-domains.ts` 时也移除映射文件自身，从基线和候选映射比较新增、删除及变更条目，选择新旧条目覆盖的测试与选择器、测试计划相关测试，避免单因映射自身被导入便触发整套测试。再从剩余变更根逆向追踪静态导入，汇总结果并去重。

`CHANGELOG.md` 的显式映射（3 个文件）：

- `tests/rex/docs.test.ts`
- `tests/workbench/project-infra.test.ts`
- `tests/workbench/public-docs-contract.test.ts`


`docs/src/**` 的显式映射（17 个文件）：

- `tests/apply/live-map-contract.test.ts`
- `tests/instance/delegated-skill-roles.test.ts`
- `tests/instance/extension-contracts.test.ts`
- `tests/instance/portable-installation.test.ts`
- `tests/portable/package.test.ts`
- `tests/rex/capability-docs.test.ts`
- `tests/rex/docs.test.ts`
- `tests/ui/launch.test.ts`
- `tests/ui/service-cli.test.ts`
- `tests/upgrade/review-controller-installation.test.ts`
- `tests/upgrade/verification-guidance.test.ts`
- `tests/verify/installed-configuration.test.ts`
- `tests/workbench/default-engineering-standards.test.ts`
- `tests/workbench/distribution.test.ts`
- `tests/workbench/docs-build.test.ts`
- `tests/workbench/public-docs-contract.test.ts`
- `tests/workbench/standalone-book.test.ts`

上述映射弥补文档内容没有静态导入边的缺口。选集与其他映射取并集；若同时命中全量触发条件，优先走全量。
有命中时把稳定去重的现存测试文件交给 `test:all` 调度。可信的零命中输出 `0 affected test files` 并退出 0。
全量回归通过本地 `just ci` 或手动 Full Tests 工作流执行。任务级完整 `forge verify` 按生效计划选择阶段，并可能继承已有阶段证据或按条件跳过。本仓的测试阶段依据变更清单选择受影响测试，可能只执行部分测试或零命中。选中测试文件只是计划，实际执行须看调度结果。

```sh
just test-affected --changed-file src/verify/wb-verify.ts
just test-affected --base "$BASE" --head "$HEAD"
```

日常开发可重复传 `--changed-file`。重命名请传两端，删除请传旧路径。若路径与选项同名，
可用 `--changed-file=--base` 或 `--changed-file ./--base`。
使用 SHA 对时须同时提供 `--base` 和 `--head`。`--head` 必须对应当前 checkout 的 `HEAD`，且 Git 状态必须干净，
包括未跟踪文件和子模块变更。候选检查失败时以状态码 1 退出，不运行测试，也不回退到全量。
两类输入互斥，且优先于 Core 清单。未提供显式参数时读取
`FORGE_VERIFY_CHANGED_FILES_FILE`，基线取 `FORGE_VERIFY_BASE_SHA`。缺少来源、清单不可读或分析不可靠时，
输出原因并走全量 `test:all`。

变更涉及固定全局路径（锁文件、TypeScript 或 Biome 配置、选择器、调度器、构建入口等）或 `.github/` 时走全量。映射无法可靠解析、依赖分析失败或需要基线比较但无法取得可信基线时也保守回退。基线比较用于清单版本例外和映射文件变更；日常 `--changed-file` 指定普通源码时无需基线，指定映射文件时自动取当前 HEAD 作为比较基线。选测意外扩大时先定位选择器报告的全量原因及映射与导入扇出，再依据原门禁验证。
清单变更也走全量，除非能从基线与候选内容证明变更仅涉及本仓 `package.json` 的顶层 `version` 或
`kit.toml` 的 `[kit].version`。
经证明的版本例外仍保留静态依赖及实际变更的版本测试。隔离 checkout 浅取候选，
基线对象可能不可读，此时保守回退全量。该检查只读本地对象，保持浅检出边界。
动作接入和固定输入示例见[实例配置](../03-workbench/instance-and-sync.md#私有配置各管什么)。

## 自研验证脚手架的治理

复杂项目的可执行脚手架与 Forge 声明两者结合。仓内共享入口及配套文档描述稳定输入、可执行命令、产物见证、失败清理及资源归属；Forge 负责有效配置、变更范围、证据和审批。以 `extensions.harnesses` 登记项目共享入口和生命周期，见[实例契约](../03-workbench/instance-configuration.md#共享验证脚手架与健康检查)。

- setup：验证前体检输入、工具、缓存及夹具，准备昂贵资源，可复用经过校验的中间产物。
- stage：消费明确输入、执行验收并保存实际结果，据阶段耗时设定有效时限。
- teardown：独立、可预期地清理本次拥有的资源，支持安全重复，失败时仍明确资源归属和清理结果。

登记只表明项目的治理约定，脚手架仍负责具体执行与清理。验证前用 `forge doctor --json` 查看健康建议和 `forge verify --plan` 查看阶段选择与静态预检。根据实际输入及影响裁决复用；必须取得配置要求的真实证据。

## 整套测试的两阶段调度

开发时可按文件缩小范围。需要保持整套调度语义时，使用以下入口。

```sh
bun run test:all tests/verify/test-suite-phases.test.ts tests/ui/sse-updates.test.ts
bun run test:all
```

`test:unit` 转发到 `test:all`，同样接受文件路径。`bun run test` 则直接调用
`bun test ./tests`。后者没有编排器的阶段屏障、分片和预处理。
常规两阶段及可选失败文件重跑的顺序如下。

```mermaid
flowchart TD
    Find["发现测试文件并校验选集"] --> Plan["规划并行作业和串行作业"]
    Plan --> Prep["按选集准备构建包与夹具"]
    Prep --> Pool["并行池，每个作业启独立 Bun 进程"]
    Pool --> Barrier["等待所有 worker 与子进程输出结束"]
    Barrier --> Serial["串行运行实时与浏览器用例"]
    Serial --> Retry["失败文件 1–3 个时逐个独占重跑一次"]
    Retry --> Report["汇总文件耗时、测试数与退出状态"]
```

1. **并行阶段**。空出的 worker 即刻领取队列中的下一项。默认大小取可用并行度与 8 中的较小值，
   一分钟负载达到可用并行度时，默认大小再取常规默认值与 `max(2, floor(可用并行度 / 3))` 的较小值。
   可用正整数 `FORGE_TEST_WORKERS` 优先覆盖，上限为 32。分片规划取零负载下的 worker 值（显式配置仍优先），不随当前负载浮动。若选中交付测试，编排器先构建一份临时 CLI，
   以只读方式供各分片复用。长文件的首个作业优先领取，以缩短尾部等待。
2. **阶段屏障**。等待每个 worker 结算，单个作业也要等子进程退出、stdout 和 stderr 都读完。
   仅看到最后一个子进程退出码时，输出处理可能还未完成。一般测试断言失败会计入汇总，
   其余文件继续运行。若 worker 本身抛出错误，调度器等其他 worker 结算后再上报，串行阶段随之跳过。
3. **串行阶段**。选中的时序敏感文件逐个启动，任意两个文件之间没有重叠。
   集合在 `scripts/test-suite-plan.ts` 中显式维护，覆盖依赖真实 `fs.watch`、SSE 和浏览器时序的指定文件。
   仅选串行文件可以直接进入该阶段，混合选集仍遵循同一屏障。
4. **失败文件重跑**。前两阶段均结束、调度器未中断且各作业均未受信号终止时，若去重后的失败文件为 1 到 3 个，逐个独占单 worker 重跑一次。
   同一交付测试文件的多个失败分片合为一次全文件重跑。设置 `FORGE_TEST_FLAKY_RETRIES=0` 禁用此行为。
   最终 JSON 中 `flaky_recovered` 列出恢复的文件，pass/fail/skip 以最终有效作业结果统计。全部恢复退出 0，仍有失败退出 1，中断保留原退出语义（130/143）。
   文件重跑和验证阶段 `flaky_retries` 各自计数，两者同时启用可能增加运行时间。阶段重试限于已经启动、正常非零退出且无 termination 的情形，启动失败、超时或信号终止不可重试。重试保留失败日志。


浏览器、文件监听和流式响应会与并发构建、Git 操作及夹具写入争用 CPU 和磁盘。
真实监听从接收变更、读取数据到产生 SSE 帧还要经过事件循环。重型任务的尾部负载
可能占掉等待预算，使正确的代码在测试中超时。阶段屏障先移除套件内部的这类叠加负载，
串行执行再避免多个实时用例相互干扰。测试仍需等待实际观测条件，并给短时抖动留出裕量。

`tests/ui/sse-fixture.ts` 的连接和每次等待指定帧采用独立的截止时间，默认各为 8 秒。
辅助函数按接收顺序消费真实 SSE 帧，超时时输出已收到的事件主题，流自身的错误直接上报。
跨进程写入也有独立的 8 秒超时，失败时将子进程的 stderr 带入诊断。用例外层时间预算
还需覆盖多个等待、启动和清理。浏览器相关用例通过 `FORGE_BROWSER_EXECUTABLE` 指定可执行文件，
应先确保文件可执行并检查服务是否启动，再沿连接、写入和帧的顺序定位卡点。

UI 测试临时服务在成功、失败和测试进程退出时回收子进程，避免遗漏服务干扰后续用例。

**代码路标**见 `scripts/test-all.ts`、`scripts/test-suite-plan.ts`、`scripts/test-suite-scheduling.ts`、
`tests/verify/test-suite-phases.test.ts`、`tests/ui/sse-fixture.ts` 和 `tests/ui/browser-fixture.ts`。
阶段测试覆盖了并行作业尚未结束、worker 抛错以及子进程已退出但输出仍未读完的情形。

## 增量准备固定的历史夹具

历史升级测试需要真实的旧版源码归档和构建包。每次在隔离 checkout 重建全部历史版本，
会重复提取 Git 对象、安装旧依赖和编译。准备器把这些输入保存在可重复使用的实例缓存，
按每件文件的固定 SHA-256 决定复用或补齐。本版脚本准备 41 件文件，
包括历史 Git 归档、CLI 包与部分版本的评审包。

```sh
just fixtures
just fixtures-json
just fixtures-args
```

默认目录为 `.workbench/fixtures/historical/`，可用 `--out <dir>` 指定其他缓存目录。
自动化可以从 `--json` 的结果读取 `manifest`、`args`、`reused` 和 `built`，
将 `args` 原样传给隔离验证子进程。人工阅读可用 `--print-args` 查看带 shell 引号的
`--fixture-env` 参数。使用参数数组可以保留路径中的空格和特殊字符。

准备器复核每个普通文件的完整字节。缓存未命中时，先把显式提供的文件复制到私有暂存区；
未提供的文件从固定 Git 提交归档或构建。默认旧版构建依赖本地离线缓存、历史锁文件和
Bun 的隔离链接布局。归档在解包之前先核对摘要，新产物也必须匹配清单后才逐件移入缓存。
历史对象缺失、离线安装失败或摘要不一致会报告受影响的夹具。修复输入后重跑可以复用
已经发布并通过复核的文件。固定对象与固定摘要一起决定测试消费的版本和字节。

`FORGE_FIXTURE_BUN_CACHE` 是可单独传入的离线依赖归档。测试编排器自行复制、验摘要和解包，
历史夹具准备器的输出参数无需包含这项输入。冷缓存重建遇到摘要错误时，依次核对历史 Git
对象、锁文件对应的依赖缓存、构建器版本和使用的离线链接布局。可复现性检查使用 Bun 1.4.4。
夹具留在本地缓存中，提交保留固定摘要与构建规则。

**代码路标**见 `scripts/prepare-historical-fixtures.ts`、`scripts/historical-fixture-releases.ts`、
`scripts/historical-fixture-cache.ts`、`scripts/README.md` 和 `tests/verify/historical-fixtures.test.ts`。

## 从冷缓存到 CI

新检出使用完整 Git 历史与 Bun 1.4.4。先运行 `just setup`，再通过 `just fixtures-json --online` 从公开 registry 准备缺失的历史依赖。
历史锁文件、Git revision、归档与构建包摘要仍须一致。默认的 `just fixtures` 则保持离线准备语义。
自动化将 JSON 中的 `manifest` 映射导出为同一作业的环境变量，再运行 `just test-all`。完整的 `just ci` 会执行这一准备步骤。

本地开发可继续使用 `just fixtures-args`，勿使用 `just --quiet fixtures-args`（会抑制配方 stdout）。将对应的 `--fixture-env` 参数传入 `forge verify --isolated`。
浏览器测试需要 Chrome，通过 `FORGE_BROWSER_EXECUTABLE` 传入真实可执行文件路径（包括空格时须保留引用）。

根级 `justfile` 集中列出开发入口，运行 `just` 可查看说明，原 `package.json` 脚本保留供底层调用。
`just build-cli` 专用于 CLI，`just build` 构建完整 CLI、UI 和 Book。完整测试、格式和类型检查也有独立 recipe。
`just clean` 清理生成物，保留持久化历史夹具和工作台数据。

## Portable 打包与冒烟

```sh
just check
just build
just package
just smoke-portable
```

`just package` 将完整构建结果、安装资产及许可和两份 README 打包到 `dist-release/`，同版本相同输入产生相同字节。
目录内包含版本化 Darwin tar.gz、其同名 .sha256 文件、SHA256SUMS.txt 和可执行 install.sh。
`just smoke-portable` 在临时隔离环境从本地归档安装，通过实际安装入口依次核对版本、初始化、同步、doctor，
再启动 Observatory 检查 `/api/health` 和 `/docs/`，结束时清理临时服务与数据。

## GitHub CI/CD 与贡献流程

`just ci` 串联依赖准备、检查、全量测试、完整构建、Portable 打包和冒烟。任何失败都会阻断后续步骤。
GitHub Actions CI（`ci.yml`）在 main 推送、PR 和手动触发时运行 macOS Runner 上的 check 与 build-and-smoke 作业。
同一 PR 的新 CI 运行会取消旧运行，其他 PR、main 推送和手动 CI 各自独立。
需要远端全量测试时，在 GitHub 仓库的 Actions 页面选择 Full Tests（`full-tests.yml`），点击 Run workflow 并选择目标分支。
该工作流仅手动触发，先准备并缓存固定历史夹具，再运行四个 test 分片，最后由 test-all 汇总确认所有分片成功。
测试与发版作业使用完整历史，测试作业发现预装 Chrome。需要完整构建的作业安装 mdBook 和 mdbook-mermaid 预编译工具。缓存命中不能代替实际验证。

发布工作流由 tag 推送或手动指定已有 tag 触发。tag 必须是 `vX.Y.Z` 正式版本，匹配两处版本号，且指向当前远端 main 可达的提交。
检查作业执行 `just check` 并核验 CI 证据。发布提交必须已有成功完成的 CI，或该提交是唯一符合条件的已合并到 main 的 PR 的合并提交，
且 PR head 已有成功完成的 CI、其 Git tree 与发布提交完全一致。证据缺失、歧义或查询失败时，发布停止，待 CI 证据可用后可手动重试。
此处 CI 证据对应 `ci.yml` 的快速检查与构建冒烟。Full Tests 提供独立的全量回归验证，本地 `just ci` 仍执行全量测试。隔离完整验证按实例配置和变更清单选择测试。
检查通过后，发行作业检出已核验的提交，执行构建、打包和冒烟，发布前重新核验 tag、版本关联及四件产物的完整性。
Docs 工作流构建 Book 并发布 GitHub Pages，成功的发行工作流会以此次发行的 tag 调用文档部署入口。

main 采用 PR-only 流程。所有变更在特性分支按英文 Conventional Commits 提交，通过 PR、检查与评审后合入 main。
禁止直接推送或强推 main、绕过合并门禁。PR 按 Summary、Changes、Verification 三节记录内容及真实验证结果。
