# forge-kit

forge-kit 是面向 Codex 的本地工程工作台。
一次对话可以解释为什么要改，交付时还需要知道改了哪个版本、谁审过、在哪验证过，以及目标端实际收到了什么。

forge-kit 把这些问题串到同一项任务上。一个工作台可以管理单仓或多个 Git 仓，
跨会话保留规格和证据，按仓核对候选提交，在本机实时查看进度。

## 核心能力

- **证据驱动的任务账本**
  SQLite 记录任务、挂载分支和事件。冻结规格后，按当前版本检查评审、验证和交付回执。
- **独立审查与隔离验证**
  业务、质量、简单性与性能、接口文档各有独立评审角色。验证在干净检出中运行项目声明的阶段。
- **Guard 物理保险丝**
  Codex 调用工具前检查受保护的 Git 操作、账本和冻结文件等写入。命令权限仍由运行环境控制。
- **Observatory 实时只读观测**
  浏览器汇总本机已登记工作台的任务、证据缺口与待办。通过 SSE 接收变化，无需在页面授予交付权限。

## 三层如何协作

```mermaid
flowchart TD
    C["L0 核心流程与角色"] --> T["Codex 工作线程"]
    W["L1 工作台实例"] -->|仓库与阶段| T
    T --> E["L2 本地引擎与 CLI"]
    E -->|核对版本| G["Git 与目标环境"]
    G -->|观测结果| E
    E -->|记录证据| L["实例账本"]
    L -->|只读| U["Observatory"]
```

## 三分钟上手

准备 Git 和 Bun，在 forge-kit 源码根目录执行。将示例路径换成一个已有 Git 主检出的根目录。
首次初始化会安装 Codex 配置和工作约定，建议先用独立的示例仓体验。
完整构建需要 `mdbook` 和 `mdbook-mermaid`。构建脚本从 PATH、`$CARGO_HOME/bin` 和 `~/.cargo/bin` 查找这两项工具。

```sh
bun install --frozen-lockfile
bun run build

workspace=/path/to/workspace
bun run forge init "$workspace"
bun run forge add-repo "$workspace" --workbench "$workspace"
bun run forge ui serve --cwd "$workspace"
```

打开 [本机 Observatory](http://127.0.0.1:4318/)。新实例可以没有任务。
完整发行包将设计与架构档案放在 `dist/docs/`。启动 `forge ui serve` 后，点击顶栏「文档」或直接打开
[本机文档](http://127.0.0.1:4318/docs/)，即可离线浏览。运行时只需发行包中的编译产物。
服务在前台运行，按 Ctrl+C 停止。接口没有逐用户鉴权，请勿转发端口。

在另一个终端进入工作台，查看已安装的命令与实例配置。

```sh
cd /path/to/workspace
export PATH="$PWD/.workbench/bin:$PATH"
forge --help
forge instance list --json
```

- 多仓项目可在共同父目录初始化，分别用 `forge add-repo` 登记直属子仓。
- `init` 默认尝试登记工作台。省略 `ui serve` 的 `--cwd` 可查看注册表中的多个实例。
- 开始正式验证前，在 `.workbench/workbench.yaml` 中声明共享或仓级验证阶段。

## 设计与架构档案

初次接手可从[导读](docs/src/README.md)了解术语和阅读路线，也可在[全书目录](docs/src/SUMMARY.md)查找具体章节。

| 篇章 | 想了解什么 | 阅读入口 |
| --- | --- | --- |
| 一、全局架构与 ADR | 规则、配置与证据由谁维护？模块之间能怎样依赖？ | [三层架构](docs/src/01-architecture/three-layers.md) · [四域与依赖红线](docs/src/01-architecture/module-boundaries.md) · [设计决策](docs/src/01-architecture/design-decisions.md) |
| 二、核心引擎（L2） | 如何判断当前提交的证据是否足以交付？ | [任务账本](docs/src/02-engine/ledger-and-evidence.md) · [评审覆盖](docs/src/02-engine/review-model.md) · [隔离验证](docs/src/02-engine/verify-and-fixtures.md) · [交付审批](docs/src/02-engine/delivery-and-ship.md) |
| 三、工作台与 Observatory | 实例如何同步配置、测绘仓库并刷新只读视图？ | [实例与同步](docs/src/03-workbench/instance-and-sync.md) · [活地图](docs/src/03-workbench/living-map.md) · [Observatory](docs/src/03-workbench/observatory.md) |
| 四、自举运维与 CLI 排障 | 如何构建和测试套件，定位命令失败的原因？ | [开发与测试](docs/src/04-operations/development-and-testing.md) · [CLI 排障](docs/src/04-operations/cli-and-troubleshooting.md) |

若需追查一次操作的来龙去脉，可从[Guard 与 Hook](docs/src/02-engine/guard-and-hooks.md)了解拦截和采集边界，
再到[审计归档与成本归因](docs/src/02-engine/audit-and-cost.md)核对记录。

### 本地预览

将 `mdbook` 和 `mdbook-mermaid` 加入 PATH，在 forge-kit 根目录运行以下命令预览。
Mermaid 脚本随书提供，浏览器可离线绘图。

```sh
bun run docs:serve
```

只构建静态站点可运行 `bun run docs:build`，输出位于 `docs/book/`。
