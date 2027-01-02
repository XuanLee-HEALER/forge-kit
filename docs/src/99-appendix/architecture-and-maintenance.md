# 附录 B：源码架构、模块边界与自举维护

维护 ForgeKit 时，首先需要判断一项改动究竟影响任务事实、执行取证、界面读取还是审计归档。账本、验证器、Observatory 和审计是四个主要领域，各自拥有对应的状态和资源生命周期。它们共享工作台配置和底层能力，源码布局与结构检查维护依赖方向。

## 源码四域拓扑

```mermaid
flowchart TD
    CLI["Bun CLI 与 Commander"] --> LedgerCLI["账本命令"]
    CLI --> Verify["验证执行"]
    CLI --> Control["UI 管理命令"]
    LedgerCLI --> Ledger["SQLite 账本与证据"]
    LedgerCLI --> Close["账本交付归档"]
    Verify --> Ledger
    Close --> Audit["审计与成本"]
    Audit --> Ledger
    Control --> HTTP["本地 HTTP 服务"]
    HTTP --> Ledger
    HTTP --> Audit
    Browser["浏览器"] --> HTTP
```

UI 只读查询账本，验证器读执行快照并发布证据。归档与账本双向协作，由文件级依赖检查无环。

| 领域 | 代码路标 | 职责 |
| --- | --- | --- |
| Ledger | `src/ledger/store.ts`、`base/schema.ts`、`base/transactions.ts` | SQLite 连接、表结构、事务追加事件与链头 |
| Ledger | `spec/`、`review/`、`readiness/`、`delivery/` | 冻结规格、评审证据、就绪及交付 |
| Verify | `src/verify/wb-verify.ts`、`execution/`、`isolation/` | 读取执行快照、准备候选并调度阶段 |
| Verify | `src/verify/receipts/`、`src/verification-runtime/failure-parser/` | 回执、证据复用及失败解析 |
| Observatory | `src/ui/http/`、`projections/`、`read-model/` | 本地 HTTP、只读投影与异步刷新 |
| Observatory | `src/ui/realtime/`、`ui/src/` | SSE 通知、浏览器界面及快照消费 |
| Audit | `src/rollout/`、`src/ledger/rollout/` | 会话记录解析、请求与用量识别 |
| Audit | `src/ledger/cost/`、`src/ledger/archive/`、`src/audit/` | 成本口径、归档产物、审计协作 |

CLI 入口在 `src/bin/cli.ts`，命令注册位于 `src/cli/`。工作台定位和配置在 `src/workbench/`，安装更新在 `src/workbench-ops/`，测绘在 `src/apply/`。Guard、Hook、Ship 和 Rex 位于各自目录，通过已有接口使用账本与配置。

底层 Git 操作归 `src/git/`，路径、文件和摘要等公共能力归 `src/shared/`，Shell 解析归 `src/command-analysis/`。验证声明及证据适用性契约位于 `src/verification-contracts/`，执行输入的见证及进程操作位于 `src/verification-runtime/`。预演和执行共用 `src/verify/execution/verification-preparation.ts` 中的只读准备逻辑。

浏览器源码在 `ui/`，用 React、Tailwind CSS 和 Base UI 构建交互。从 `ui/src/main.tsx` 和 `ui/API.md` 定位请求及契约，公共类型入口为 `ui/src/contracts.ts`。服务端 `src/ui/read-model/` 调度投影，`src/ui/projections/ledger-reader.ts` 在只读同步事务中查账本。

## 六条静态依赖规则

规则由 `scripts/check-structure.ts` 维护，以下路径均相对 `src/`。按解析文件检查直接依赖，无豁免名单。

| 编号 | 来源 | 禁止直接依赖 | 防止的耦合 |
| --- | --- | --- | --- |
| 1 | `shared/` | 其他源码域 | 公共能力反向携带调用方规则 |
| 2 | `git/` | `ledger/`、`ui/`、`audit/`、`verify/`、`guard/`、`hooks/`、`ship/`、`apply/`、`rt/`、`cli/`、`workbench/`、`workbench-ops/`、`verification-runtime/`、`verification-contracts/`、`workflow/`、`cli-base/`、`assets/`、`rollout/`、`hook-protocol/`、`rex/`、`skill/`、`instance-registry/` | Git 操作依赖任务、界面或配置策略 |
| 3 | `ledger/`、`audit/`、`verify/`、`guard/`、`hooks/`、`ship/`、`apply/`、`rt/`、`git/`、`shared/`、`verification-runtime/`、`verification-contracts/`、`workflow/`、`cli-base/`、`assets/`、`rollout/`、`hook-protocol/`、`command-analysis/`、`workbench/`、`rex/`、`skill/`、`workbench-ops/`、`instance-registry/` | `ui/` | 领域和底层引入 UI 实现 |
| 4 | `ledger/` 中除原 `ledger/cli/` 外的代码 | `ledger/cli/`、`cli/ledger/` | 账本内部反向依赖参数或输出适配 |
| 5 | `ui/` | `ship/`、`guard/`、`apply/`、`ledger/cli/`、`cli/ledger/`、`ledger/delivery/`、`ledger/archive/files.ts`、`ledger/archive/files-staging.ts`、`audit/archive/files.ts`、`audit/archive/files-staging.ts`、`rex/`、`skill/`、`workbench-ops/` | 观测服务直接调用交付、守卫、扫描或上层命令实现 |
| 6 | `instance-registry/` | 除 `workbench/`、`shared/` 和自身外的源码域 | 登记与脱敏能力反向依赖上层流程 |

CLI 可接入 UI 管理命令，UI 投影可以调用账本门面和只读查询。核心业务表的 SQL 归账本领域，结构检查在 `src/ledger/` 外拒绝可识别的直接 `.db.query()`、`.db.prepare()`、`.db.run()`、`.db.exec()` 调用，包括静态字符串下标、可选链和括号形式。

检查器解析静态导入、重导出、类型引用及字面量动态导入和 require，并通过深度优先遍历检查文件级循环。六条规则检查直接边，无法覆盖计算路径或未解析引用。SQL 检查同样依赖静态语法，运行时仍须遵守接口。布局检查拒绝 `src/` 根直属文件和符号链接（除 `.DS_Store`）以及 `tests/` 根直属的 `.test.ts` 文件和同名符号链接。

`bun scripts/check-structure.ts` 可单独运行结构检查，完整 `just check` 还包括 TypeScript、Biome 与版本一致性检查。允许方向、规则诊断及循环的夹具见 `tests/workbench/structure-check.test.ts`。

## 本地开发入口

macOS 源码 checkout 需 Git、满足项目依赖要求的 Bun、just 和 Codex，完整构建还需 mdBook 及 mdbook-mermaid。根包使用严格模式 TypeScript、ES modules 与锁定依赖。

```sh
just setup
just forge --help
just check
just build
```

| 产物或入口 | 用途 |
| --- | --- |
| `bin/forge` | 源码 checkout 优先执行源码入口，安装包使用 `dist/cli.js` |
| `dist/cli.js` | Bun CLI，内嵌 Shell 解析器及验证辅助脚本 |
| `dist/ui-server.js` | Bun HTTP 服务 |
| `dist/ui/` | 浏览器的 `index.html`、`app.js`、`app.css` |
| `dist/docs/` | 完整构建产生的离线书 |
| `docs/book/` | `just docs-build` 产生的独立书 |
| `.workbench/bin/forge` | 执行工作台所安装的 CLI |

完整构建由 `scripts/build.ts` 调用 `build-ui.ts` 和 `build-docs.ts`。便携打包由 `scripts/package-portable.ts` 处理现有完整构建产物。仅需 CLI 时可用 `just build-cli <output>`，输出应为空目录或已有 CLI 专用目录。受管二进制包只包含 `cli.js`，UI 和文档由套件发行目录提供。

用 `./bin/forge --version` 与 `bun dist/cli.js --version` 对照源码和构建版本。涉及工程规则时分别查 `instance show engineering default --json`，核对退出状态和有效配置。版本由 `package.json` 与 `kit.toml` 同步维护，`scripts/check-version.ts` 核对一致性。

编辑书稿可用 `just docs-serve` 预览。源码或构建变化后，按[安装与升级](../00-start/installation.md)选择已确认的套件来源同步。

## 自举维护

同一 checkout 可能既是 ForgeKit 源码也是开发工作台。通用约定和 skill改在 `core/`，新实例初始化模板放在 `templates/`，实例保留其私有 `AGENTS.local.md` 和 `.workbench/workbench.yaml`。本仓独立研发使用的 skill 存于 `dev-skills/`，通过 `just sync-dev-skills` 投影到本地 `.agents/skills/`；它们独立于工作台同步及便携发行包。例行同步按安装计划更新受管副本，源码同步在临时目录执行 CLI-only 构建。

初始化和同步应在隔离目录验证。将下方路径换为独立空目录。

```sh
workspace=/path/to/workspace
./bin/forge init "$workspace" --no-ui-register
./bin/forge sync "$workspace" --no-ui-register
"$workspace/.workbench/bin/forge" --help
```

同步后核对安装锁和实际生效的 skill 与 reference。工作台、repo card 与配置来源见[工作台配置](../03-control-plane/workbench-and-config.md)。

小范围改动执行定向或受影响自测，稳定候选按账本配置验证。涉及真实外部协议时按[规格与冻结](../02-workflow/spec-and-freeze.md)中的 Live Contract First 取得授权范围内可核实事实；测试记录应区分 mock 行为与真实协议响应。

## 受影响测试

日常维护时，单个文档或模块的小改动通常只影响部分测试。测试选择器依据源码依赖和隐式运行关系缩小范围，并在无法可靠判断时要求全量测试。

`bun run test:affected` 从变更路径逆向追踪静态导入，并补入子进程、CLI、书源等隐式依赖的映射。相关规则位于 `scripts/test-affected.ts` 和 `scripts/test-affected-domains.ts`，结果由 `test:all` 调度。跨目录变更取并集，可信零命中报告 `0 affected test files` 并退出 0。

```sh
just test-affected --changed-file src/verify/wb-verify.ts
just test-affected --base "$BASE" --head "$HEAD"
```

日常开发可重复传 `--changed-file`，删除需传旧路径，重命名需传两端。SHA 模式须成对给 base、head，head 必须对应干净 checkout 的 HEAD，否则失败。没有显式参数时读取 Core 提供的 `FORGE_VERIFY_CHANGED_FILES_FILE` 和 `FORGE_VERIFY_BASE_SHA`。

锁文件、共享配置、构建或调度入口变更等全局触发条件会选全量，依赖分析不可靠时也会保守回退。对 package.json 顶层 version 或 kit.toml 的 kit.version，仅在可比较基线与候选并证明其余内容一致时应用版本例外。映射文件变更需要比较新旧条目，并纳入对应测试与选择器自测。

任务级完整验证按实例策略选择阶段，可能继承有效阶段回执或跳过不适用阶段。选择器提供计划，实际范围须核对调度结果及回执。参见[因果验证](../02-workflow/causal-verification.md)。

## 测试编排与信号清理

测试套件包含大量可并行运行的测试，也有依赖时序及独占资源的用例。调度器分别组织这两类作业，并负责中断时清理临时环境。

```sh
bun run test:all tests/verify/test-suite-phases.test.ts tests/ui/sse-updates.test.ts
bun run test:all
```

`test:unit` 转发给 `test:all`，而 `bun run test` 直接运行 Bun 测试。编排器按文件规划并行和串行阶段，使用独立临时 HOME 和夹具环境，必要时准备 CLI 包。

```mermaid
flowchart TD
    Plan["选择并规划测试"] --> Prep["准备临时产物和夹具"]
    Prep --> Pool["并行 worker"]
    Pool --> Barrier["所有作业结束且输出读完"]
    Barrier --> Serial["逐个执行时序敏感测试"]
    Serial --> Retry["符合条件的独占重跑"]
    Retry --> Report["最终测试计数与退出状态"]
```

并行 worker 默认不超过可用并行度与 8 中的较小值，高负载时降低并发，也可通过正整数 `FORGE_TEST_WORKERS` 覆盖（上限 32）。分片规划按零负载的 worker 值计算，确保独立分片的一致性。阶段屏障等待全部作业退出、读完输出，串行集合在 `scripts/test-suite-plan.ts` 中明确维护。

两阶段均结束且无中断或信号终止时，若有 1 至 3 个去重后的失败文件，逐个独占重跑一次。`FORGE_TEST_FLAKY_RETRIES=0` 禁用该行为，最终 JSON 中 `flaky_recovered` 记录恢复的文件。中断退出语义为 SIGINT 130、SIGTERM 143；相关调度及清理位于 `scripts/test-all.ts` 和 `test-suite-scheduling.ts`。

实时用例应等待实际观测条件。SSE 夹具对连接及帧等待分别设置截止时间，超时列出已采集主题。Chrome 测试用 `FORGE_BROWSER_EXECUTABLE` 指定可执行文件，保留路径引用，并确保临时服务在成功或失败后结束。

## 固定历史夹具

历史升级测试需要固定的 Git 归档、CLI 包及评审包。准备器按固定 SHA-256 核对现有缓存，增量重建缺失或失效项，拒绝错误摘要。默认缓存路径为 `.workbench/fixtures/historical/`，源提交与摘要见 `scripts/historical-fixture-releases.ts` 等清单。

```sh
just fixtures
just fixtures-json
just fixtures-args
```

自动化可以消费 JSON 的 `manifest`、`args`、`reused` 和 `built`，按数组把参数传给隔离验证。人工用 `just fixtures-args`，不要添加 `--quiet`，以免抑制配方输出。当前项目依赖由配置的 prepare 动作负责，历史准备器只负责固定旧版夹具。

默认准备过程使用离线依赖；在获得联网授权后，冷缓存可用 `just fixtures-json --online` 准备。摘要不符时核对历史 Git 对象、锁文件、依赖缓存和构建器版本。测试编排器还可独立消费 `FORGE_FIXTURE_BUN_CACHE` 的固定离线归档，复制并核验后才解包。

## 便携打包、CI 与发布

```sh
just check
just build
just package
just smoke-portable
```

`just package` 将完整构建、安装资产及许可和 README 打包到 `dist-release/`。输出为版本化 Darwin tar.gz、同名 .sha256、SHA256SUMS.txt、install.sh。冒烟在隔离环境安装实际归档，检查版本、初始化、同步、doctor，以及 Observatory 的 `/api/health` 与 `/docs/`，并清理服务和数据。

`just ci` 串联依赖准备、检查、历史夹具与全量测试、完整构建、打包和冒烟。GitHub CI 在 main 推送、PR 和手动触发时运行检查和构建冒烟；Full Tests 工作流仅手动触发，以四个分片与汇总作业确认全量回归。两者提供独立证据，缓存命中不能代替实跑。

发行流程要求正式 tag `vX.Y.Z` 匹配 manifest 版本，并指向当前远端 main 可达提交。发布提交须有成功 CI，或满足唯一已合入 main 的 PR、成功的 PR head CI 和相同 Git tree 条件。证据缺失、歧义或查询失败都会阻止发布；发行前还会复核标签与产物完整性。

Docs 工作流构建书并发布 GitHub Pages，成功发行也会按对应 tag 调用部署入口。项目采用 PR-only main，特性分支以英文 Conventional Commits 提交，经 PR、检查及评审后合入。PR 记录 Summary、Changes、Verification 及真实验证结果。
