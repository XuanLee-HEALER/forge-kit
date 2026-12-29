# 实例配置、Sync 同步与 Skill 定制

设想一个工作台下有服务和客户端。服务验证需要干净 checkout，客户端沿用常规工作树。
一次套件升级更新了评审 Skill，本地还要保留一段团队适用的交付说明。
如果把两种项目的命令和团队说明都写进安装后的文件，下一次同步就无法区分更新和本地定制。

工作台把安装来源、实例输入和实际被消费的文件分别保存。同一份套件可以渲染出多个工作台，
每个实例各自选择 repo、环境、验证阶段、交付终点和模型档位。排查时沿这三个问题定位。

- 操作者希望使用什么设置？看私有配置与素材。
- 安装当时发布了什么？看受管文件和安装锁。
- 当前命令解析出了什么？看实例接口的值及来源。Skill 描述、正文和引用的 reference 一起生效。

## 从配置到生效内容

```mermaid
flowchart TD
    Release["套件清单与核心骨架"] --> Plan["受管安装计划"]
    Templates["首次初始化模板"] --> Private["实例私有配置与素材"]
    Private --> Plan
    Plan --> Journal["待发布操作与备份"]
    Journal --> Managed["受管文件和安装锁"]
    Managed --> Skill["已安装 Skill 与角色"]
    Private --> Settings["运行时实例设置"]
    Settings --> Queries["实例查询与阶段入口"]
    Skill --> Queries
    Managed --> Doctor["Doctor 诊断"]
    Private --> Doctor
    Release --> Doctor
```

改变验证阶段只需修改对应配置，下一次解析会读到新设置。改变模型档位或本地 Skill 素材还涉及安装产物，
需要同步才能使安装出的角色或 Skill 使用新的定义。配置中写下的值与安装出的副本要分别核对。

### 私有配置各管什么

| 输入 | 用途 | 典型检查 |
| --- | --- | --- |
| `.workbench/workbench.yaml` 的 `repos` | 登记引擎识别的项目 repo | 根 repo 用 `.`，并列 repo 用直属 repo 名。首次模板为 `[]` |
| 同文件的 `ledger` | 账本启用、保留期、豁免范围与受保护代码 | 核对文件、行数和路径约束 |
| 同文件的 `guard` | 生产数据库目标、保护分支、标签和命令限制 | 核对实例策略和运行环境，详见 [Guard 与 Hooks](../02-engine/guard-and-hooks.md) |
| 同文件的 `extensions` | 选择动作、阶段、验收、评审、交付、只读查询和 Skill 定制等 | 用 `forge instance contract <kind>` 核对字段契约 |
| `.workbench/models.toml` | 把 `mechanical`、`standard`、`deep` 档位映射到模型和推理强度，并为各评审角色选择档位 | 核对安装后 `.codex/agents/` 中的模型与推理强度 |
| `.workbench/ship-policy.yaml` | 配置交付策略，包括快轨禁区 | 用当前实例策略解释交付判定 |

repo 存在于磁盘上和 repo 已登记是两个事实。登记影响本地 Hook 和任务归属，
[地图扫描](living-map.md)还可以从文件系统发现候选 repo。实例配置的 `repos` 回答登记问题。

`extensions.actions.<id>.purpose` 区分动作用途。准备动作使用 `prepare`，直接由
`extensions.verification.prepare` 按 ID 引用，不能绑定为阶段。验证动作使用 `verify`，
先由 `extensions.stages` 绑定，再把阶段 ID 写入 `stages`。下例给已登记的根 repo 单独启用隔离验证。

```yaml
extensions:
  actions:
    deps:
      purpose: prepare
      cwd: "."
      argv: ["bun", "install", "--frozen-lockfile", "--ignore-scripts"]
      inputs: ["package.json", "bun.lock"]
    check: {purpose: verify, cwd: ".", argv: ["bun", "run", "check"], inputs: ["package.json"]}
    affectedTests:
      purpose: verify
      cwd: "."
      argv: ["bun", "run", "test:affected"]
      inputs: ["package.json", "bun.lock", "scripts/test-affected.ts", "scripts/test-all.ts", "scripts/test-suite-plan.ts", "scripts/test-suite-scheduling.ts"]
  stages:
    staticCheck: {action: check, always: true}
    affectedTests: {action: affectedTests, depends_on: [staticCheck]}
  verification:
    stages: [staticCheck, affectedTests]
    fail_fast: false
    max_parser_input_mb: 8
    repos:
      ".":
        environment: isolated
        prepare: [deps]
        max_parser_input_mb: 16
```

`cwd: "."` 映射到目标 checkout 根，`inputs` 相对于动作目录。
`extensions.verification.repos.<repo>.prepare` 省略时继承全局准备列表，显式列表整组替换，`[]` 清空。
`environment`、`stages`、`required_evidence`、`fail_fast` 独立继承。默认 `worktree` 跳过准备，
`isolated` 顺序运行准备动作后再执行阶段。多语言项目可按[地图草案](living-map.md)分别配置。

如需按路径筛选阶段，在 `extensions.stages.<id>.when_globs` 声明非空字符串数组，例如
`when_globs: ["services/**", "rules.json"]`。字段只允许用于绑定 `purpose: verify` 的阶段。
规则与 `non_advanceable_globs` 的 repo 相对路径语法相同，支持 `*`、`**`、`?`，裸文件名匹配 repo 根。
配置报错会指出该字段及不合法的数组项。省略时该阶段总会被选中，示例中的测试选择器因此也会收到可信空集。

每次完整验证必须实跑的阶段可设置 `always: true`，默认 false。选中动作的 `inputs` 和动作或阶段声明的 `required_fixture_env` 在准备及隔离检出前预检。夹具要求为非空变量名数组，运行时使用 `--fixture-env` 显式提供对应可读文件。

`depends_on` 是可选的验证阶段 ID 数组，默认无依赖，仅适用于 `purpose: verify` 阶段。
元素不得重复，且须引用有效的其他验证阶段。每个有效列表中的直接依赖都必须已列入且位于依赖者之前。
配置存在非法引用、环或顺序错误时，`forge doctor` 与 `forge verify` 均在执行前报错。
验证阶段未被条件选中、成功或失败已有效豁免时，满足直接依赖；未豁免失败或依赖受阻则阻塞下游选中阶段。
`fail_fast` 仅接受布尔值，默认 `false` 继续独立阶段；设为 `true` 在首次未豁免失败后立即停止。
仓级 `fail_fast` 可显式设为 `false` 覆盖全局 `true`。
`extensions.stages.<id>.flaky_retries` 仅适用于验证阶段，接受整数 0 到 2，默认 0。其他位置、布尔、小数、负数和超限值均报字段错误。
正值纳入整体及增量策略摘要。只对已启动且正常非零退出、无终止的阶段追加尝试；成功即停止，启动失败、信号、超时等终止不重试。

完整验证比较当前挂载 repo 的基线与候选，并把只读变更清单交给选中的动作。
变更输入、选择回执和有效跳过的判定见[阶段执行、回执与失效](../02-engine/verify-and-fixtures.md#阶段执行回执与失效)。
仓内接入及全量回退见[受影响测试](../04-operations/development-and-testing.md#受影响测试)。

`max_parser_input_mb` 接受 1 到 64 MiB 的整数，repo 覆写优先于全局，省略时缺省为 4 MiB。
本例根 repo 的有效上限为 16 MiB，其余 repo 缺少覆写时使用 8 MiB。用 `forge instance contract verification` 查看字段规则，
用 `forge instance list --json` 查看配置。无效值由 `forge doctor` 报告字段和范围。

未声明交付设置时使用内置 `ship` 阶段与 `pr` 终点。运行阶段以前要核对其用途与执行授权。

用工作台自己的入口读取生效值。

```sh
cd /path/to/workspace
export PATH="$PWD/.workbench/bin:$PATH"
forge instance list --json
forge instance show verification default --json
forge instance show skill review --json
forge instance contract verification --json
```

`list` 列出解析后的项目及来源。可选的评审策略只有配置后才出现，可用
`forge instance show review default --json` 核对其 `source` 和 `value`。
`contract` 给出可配置字段与验收方式，也能在工作台之外查询。
`instance run <stage-id>` 会实际运行阶段，排查配置和来源时先用查询入口。

## 独立防护边界配置

L1 可选扩展 `extensions.security` 定义交付前已有防护契约的核对边界。支持全局默认与 `repos.<repo>` 逐字段覆盖。

| 字段 | 类型与默认 |
| --- | --- |
| `mode` | `none`（默认）或 `pre_delivery` |
| `exposure`、`auth_boundary` | 非空字符串，省略则默认空字符串 |
| `multi_tenant`、`agentic` | 布尔值，默认 false |
| `untrusted_inputs`、`assets`、`out_of_scope` | 非空字符串项组成的数组，默认 [] |

仓级显式 false、none 或空数组覆盖继承值，数组整体替换。未知字段、仓名、非法模式、null 或类型错误均定位报错，即使查询其他仓也不忽略无效配置。

```yaml
extensions:
  security:
    mode: pre_delivery
    exposure: Internal service
    auth_boundary: Service owns authorization
    assets: [Project records]
    repos:
      client:
        mode: none
```

示例假定 client 已登记。用 `forge instance contract security --json` 查字段契约，用 `forge instance show security [default|<repo>] --json` 查有效值和来源，省略 ID 默认全局；根仓使用 `.`，名为 default 的仓使用 `./default`。旧实例默认 mode none，无需迁移。实例 list 仅在显式配置后列出相关生效项。

Apply、grill、feature 可根据现有 HTTP、RPC、鉴权、数据库、文件、CLI 与 LLM 工具入口归纳职责，用 2–4 道白话选择题请操作者确认或调整，代拟实例配置或任务 SSOT 的 `## Security Boundary` 声明。配置变更需要授权；任务声明沿规格确认流程。具体启用门控与裁决见[独立防护核对](../02-engine/review-model.md#独立交付前防护核对)。安装与 sync 投影 `reviewer-security` 和 `security-rubric.md`，Doctor 核对受管文件及模型；私有配置仍由实例维护。

## 工程规范与实例偏好

默认工程规范的受管来源是 `.agents/skills/feature/references/default-engineering-standards.md`。
它依次定义工程不变量（Engineering Invariants）、实现偏好（Implementation Preferences）和基线约定（Baseline Conventions）。
硬约束涉及权威状态、所有权、依赖方向、失败语义、外部契约、信任边界和资源生命周期；
实现偏好用于选择合适的初版结构，基线约定继续遵循目标仓的工具、命名、测试和命令契约。
CLI 内置规则从同一发布文档派生，即使实例未配置扩展也能查询七条不变量及六条启用偏好。
实现与评审通过同一入口读取当前仓规则，[角色判定详见评审模型](../02-engine/review-model.md#工程约束在评审中的适用)。

在 `.workbench/workbench.yaml` 的可选 `extensions.engineering` 下声明全局规则与仓级规则。
以下示例假定已登记根仓 `.`，可将内容合并到已有的 `extensions` 映射：

```yaml
extensions:
  engineering:
    invariants:
      - id: audit-context
        rule: Every audit entry identifies its actor.
    preferences:
      - id: named-results
        rule: Prefer named fields for complex results.
      - id: IP-03
        disabled: true
    repos:
      ".":
        invariants:
          - id: transaction-scope
            rule: All writes in one request share its transaction.
        preferences:
          - id: IP-03
            disabled: false
```

先应用内置清单，再应用全局设置，最后分别叠加各仓设置。仓级键必须是已登记 repo 的规范路径
（根仓用 `.`，不可写 `./service` 等别名）。全局允许 `invariants`、`preferences` 和 `repos`，
仓级只允许前两项，两类规则数组均可省略或为空。各仓的合并互相独立。

- 不变量仅接受 `{id, rule}` 追加，禁止任何 `disabled` 字段（含 false）、内置 ID 重用和仓级覆盖全局不变量。
- 偏好可用 `{id, rule}` 新增或替换并启用。已知 ID 可用布尔 `disabled: true` 关闭，保留原文且不能同时给 `rule`。
  `disabled: false` 恢复原文，也可携带新的非空规则；未知 ID 仅给开关非法。仓级可恢复全局关闭项。
  偏好不能引用或冒充硬约束 ID。
- ID 须以 ASCII 字母或数字开头，后续仅接受 ASCII 字母、数字、下划线及短横线。
  同数组 ID 不得重复，比较时不区分大小写。空白规则、错误类型、缺必要字段、未知键和未登记仓均非法。

在工作台根执行以下公开查询：

```sh
forge instance contract engineering --json
forge instance show engineering --json
forge instance show engineering default --json
forge instance show engineering . --json
forge instance list --json
forge doctor --json
```

省略 ID 或使用 `default` 取得全局有效规则；查询任意已登记仓，即使没有仓级配置，也可取得该仓有效规则。
根仓用 `.`，名为 `default` 的仓用 `./default`。
JSON 沿用实例条目格式，`kind` 为 `engineering`，`id` 为查询范围。
`value.invariants` 每项包含 `id`、`rule`、`source`，`value.preferences` 每项还包含布尔 `enabled`。
记录的 `source` 为 `default` 或 `workbench`，后者包括全局或仓级写入、关闭及恢复。
显式关闭项仍包含在结果中。只有配置此扩展时 `list` 才新增 engineering 项，首条为全局默认范围，后续为显式配置的仓。
若显式配置了名为 `default` 的仓，列表中两个 engineering 项的 `id`（`default`）及 `source` 相同。
首条全局规则用 `default` 回查，后续同名仓用 `./default` 回查。未知仓查询失败。即使查询默认范围，也会验证整个扩展；任一仓配置错误时查询非零退出且无部分结果，
`doctor` 报告错误。修正或删除错误配置后重新查询即可恢复。无配置时 list 与 doctor 的既有行为保持不变。

工程不变量与冻结规格始终优先，实现偏好可依实际语境或语言惯例直接偏离，无需逐条决定或冻结。
既有 Tech Stack Check 的冻结选型、avoid 及偏离审批继续按原流程处理。

## 配置提交主题策略

在 `.workbench/workbench.yaml` 的现有 `extensions` 下加入 `commit_policy`。本例适用于已登记根 repo `.` 的工作台。

```yaml
extensions:
  commit_policy:
    repos: ["."]
    subject_pattern: '^(feat|fix|docs): [A-Za-z][A-Za-z0-9 .,!?-]*$'
    max_subject_length: 72
    guidance: "Use an English subject such as feat: Add search."
```

`repos` 省略或为空数组时覆盖所有已登记 repo。非空时逐项使用已登记的 repo 名。
`subject_pattern` 接受非空白 JavaScript 正则字符串，匹配范围由表达式自身的锚点决定。
`max_subject_length` 接受 1 到 500 的整数，按 Unicode 码点计数，达到上限仍可通过。
至少提供一条规则，两条均配置时必须同时满足。可选的 `guidance` 字符串会随拒绝反馈返回。

```sh
forge instance contract commit_policy
forge instance list --json
forge instance show commit_policy default --json
forge doctor .
```

`contract` 无需配置即可查询。配置有效时，`list` 和 `show` 返回相同的 `default` 条目。
配置无效时，`doctor` 会指出对应字段。缺省时，`list` 省略该项，`doctor` 无相关提示。

## 配置任务运行目录清理

在 `.workbench/workbench.yaml` 的现有 `extensions` 下加入 `runs_cleanup`。以下示例适用于已登记根仓 `.` 的工作台。

```yaml
extensions:
  runs_cleanup:
    warn_total_mb: 1024
    min_dir_mb: 256
    extra_globs: ["**/*.ndjson", "**/heap*.json"]
    protect_globs: ["**/keep.json"]
    repos:
      ".":
        min_dir_mb: 512
        extra_globs: ["**/.next", "**/dist"]
        protect_globs: ["**/dist/reports"]
```

两个阈值均为正整数，单位为 MiB，默认值分别为 1024 和 256。两组模式默认为空数组，仓级配置默认为空映射。
模式用 `Bun.Glob.match` 匹配相对于 `.workbench/runs/<task_id>/` 的 POSIX 路径。
例如 `**/heap*.json` 同时匹配顶层和深层的堆快照。请给以星号开头的 YAML 字符串加引号。
空白模式、绝对路径、含 `..` 路径段或反斜杠的模式均无效。这里只接受声明式数据，不能配置清理脚本。

每个任务单独计算规则。选择模式和保护模式各自合并全局与所有挂载仓的值并去重。
挂载仓中只要有仓显式设置 `min_dir_mb`，就取这些显式值的最大值。例如全局为 256、两仓分别为 64 和 128 时，有效阈值为 128。
没有仓显式设置时才用全局值。`warn_total_mb` 只允许在全局设置。

用 `forge instance contract runs_cleanup` 查看协议，使用 `forge instance list` 或
`forge instance show runs_cleanup default --json` 核对配置。未知字段、未登记仓或非法值会使 `forge doctor` 报错，并阻止清理预览与执行。
`extensions.optional_skips` 可包含 `runs_cleanup`，不会跳过配置校验。
执行前请核对[预览与保护范围](../04-operations/cli-and-troubleshooting.md#清理已关闭任务的分支工作树与运行目录)。

## 初始化与同步的发布边界

`kit.toml` 声明渲染、复制、角色和 CLI 资产，并列出只在初始化时补齐的模板目标。
`forge init` 在首次安装时创建缺失的私有骨架，再用其设置生成受管资产。
如果目标已有安装锁，按已有锁计算受管更新。已有未受管文件与首次安装冲突时默认拒绝，
首次安装的 `--force` 可在操作者确认后处理普通文件冲突。

| 归属 | 代表性路径 | 更新来源 |
| --- | --- | --- |
| 受管规则和运行入口 | `AGENTS.md`、`.codex/hooks.json`、`.codex/config.toml`、角色、`.workbench/bin/` | 套件文件、模型档位和工作台模板变量 |
| 受管 Skill | `.agents/skills/<id>/SKILL.md` 及计划纳入的 reference | 核心 Skill 和已声明的定制素材 |
| 私有输入 | `AGENTS.local.md`、实例 YAML、模型档位、交付策略、定制素材 | 操作者维护。已有私有文件由同步保留 |
| 实例工作材料 | repo card、领域卡、任务 spec、运行材料、账本及本地环境凭据 | 由对应流程维护 |

初始化另建必要的目录和忽略规则。同步也会确保领域卡和审计材料有相应的私有忽略规则。
初始化和同步成功后通常会登记到本地 UI 注册表，`--no-ui-register` 可跳过这一步。
注册失败报告警告，已经完成的安装保留。

### 安装计划如何判定覆盖权

v0.13.9 的计划先解析配置和 Skill 及其 reference，再渲染骨架和角色。若从带源码的套件 checkout 安装，
CLI 会在临时目录从当前源码构建，避免 checkout 中的旧构建产物混入。发行目录没有该入口源码时读取发行包。

`.workbench/kit-lock.json` 保存套件名、版本、来源目录、可取得的来源提交和受管文件摘要。
同步把上次锁中的摘要、当前磁盘内容和新计划逐路径对照。

1. 上次纳管、磁盘仍匹配上次摘要的文件，可按计划更新或在退役时删除。
2. 路径已纳管，且磁盘内容和权限已符合新计划时，可保留文件并校正锁记录。
3. 计划需要占用的路径有未受管内容或本地修改时，报告所有权冲突。先检查并另存本地版本，
   把长期定制移到私有入口，再从预期的套件来源重试。
4. 若旧 Skill 或 reference 已退出计划、磁盘内容又有本地修改，保留该文件并报告。其他私有邻居也留在原处。

计划与备份会先发布到 `.workbench/sync-journal`，然后逐项写入受管文件，最后发布新锁。
单项已经匹配目标内容和权限时，恢复过程跳过该项。仍处于旧状态时，按原计划继续。
磁盘内容若在两种状态之外，停止并报告冲突，保留可用的旧内容备份与待发布材料。
这是可重放的发布边界。同步中断时，先处理该次日志报告的冲突，再检查最终安装状态。

若安装入口自身损坏，可以从套件目录运行以下命令。确认所选套件版本和目标目录后再同步。

```sh
cd /path/to/forge-kit
./bin/forge doctor /path/to/workspace --json
./bin/forge sync /path/to/workspace --no-ui-register
```

## Skill 定制如何进入安装计划

需要为评审 Skill 加一条团队约定时，在 `extensions.skills` 为该核心 Skill 声明一种模式。
例如，下面的设置让团队说明在核心正文前出现。源文件放在工作台内的私有目录。

```yaml
extensions:
  skills:
    review:
      prepend: .workbench/skill-addenda/review.md
```

| 模式 | 输入与实际生成结果 |
| --- | --- |
| `prepend` | 单个 Markdown 补充文件。提取正文，加入补充标题和分隔线，置于核心正文前。Skill 描述增加本地补充标记 |
| `append` | 单个 Markdown 补充文件。保留核心文档，在其后加入补充标题和正文 |
| `override` | 目录，内有完整 `SKILL.md`。也接受仅写目录字符串。覆写版需保有同一个 Skill 名，提供非空描述和正文 |

定制路径先过工作台内相对路径与文件安全检查，源放在 `.agents/`、`.codex/` 之外。
补充文件可以有 frontmatter，合成时取去掉 frontmatter 并修剪首尾空白的正文。
配套的 reference（及 `assets/`、`scripts/` 等随附文件）由 Markdown 的链接、图片以及受识别的行内代码路径选入计划。补充素材只收集
`references/`、`assets/`、`scripts/` 下的文件，核心 Skill 和完整覆写也能引用目录内其他合法相对文件。
源文件旁的 reference 按相同相对路径跟随到安装目录。补充与核心出现同路径或文件和目录冲突时停止安装。
前置补充还检查安装卷的大小写或名称归一化可能造成的别名冲突。

安装锁对定制项保存模式、来源与资源摘要。三个正文摘要分别回答不同问题。

| 字段 | 覆盖的字节 | 用途 |
| --- | --- | --- |
| `core_base_sha256` | 套件的完整核心 `SKILL.md` | 标记这次定制所对照的核心版本。完整覆写也保留该坐标 |
| `supplement_body_sha256` | 前置补充提取后、修剪过的正文字节 | 定位前置补充漂移，v0.13.9 在 `prepend` 模式记录 |
| `rendered_sha256` | 最终安装文档的完整字节 | 与 `managed_files` 中的对应摘要互相核对 |

首次安装和正常升级时，核心 Skill 的相对资源随入口安装在同一技能目录。`kit-lock.json` 的 `managed_files` 逐路径记录安装字节的 SHA-256。
例如 v0.13.13 的 `pr-triage` 将 `references/triage-playbook.md` 随 `SKILL.md` 安装；从缺少该手册的旧版同步时，手册会随核心入口更新而新增。
重复同步保留相同的文件内容和摘要。

同步后，通过 `forge instance show skill pr-triage --json` 等查询复查实际安装的描述、正文、路径和来源，从文档本身沿相对路径读取资源。
只更新素材而未同步时，已安装副本仍有原来的内容。查询会核对安装文件与锁以及配置中的模式和路径；
完整覆写还会比较源文档与副本。补充素材和资源的漂移可用 Doctor 进一步核对。
覆写所对照的核心发生变化时，`sync` 保留覆写并给出诊断。维护者可以据此检查上游新约定对本地流程的影响。

## Doctor 报告如何解读

`forge doctor [<dir>] --json` 返回 `ok`、`root`、`issues`、`extension_hints` 和 `hooks_trust`。
`issues` 里的条目带检查名和级别。存在 `error` 时 `ok` 为假，命令以失败退出。
只有警告时，可按适用场景判断是否影响接下来的工作。

- **安装完整性**核对入口可读性和执行权限、安装锁、受管文件摘要、角色模型与 Hook。还会提示待处理的同步中断。
- **配置与策略**核对验证和交付引用、动作目录、运行时设置、生产目标声明及凭据配置。它也会检查常见明文密钥迹象。
- **Skill 来源**核对模式、路径和摘要绑定。套件来源仍可读时，尝试重新组装正文与 reference 并检查漂移。
  来源目录不可用时报告警告，仍可核对安装锁及可验证的本地定制。
- **工作材料**检查登记 repo 的卡片、地图结构与索引，并通过只读账本连接校验事件链。

`doctor` 检查项目动作的路径格式。生效的 `prepare` 或验证动作若声明了 `inputs` 或带目录的相对程序路径，
会在 `verification` 警告中列出动作 ID，提示文件检查延迟到 `forge verify` 选定 SHA 后执行。
届时按提交树核对文件和程序可执行位。外部程序能否在本机运行由诊断和执行入口检查，读取验证策略只需其声明。私有适配器的文件则在实例目录检查。

`extension_hints` 带扩展名、适用范围、原因与契约命令。例如缺验证阶段会按 repo 提示，
缺失败解析器会按 repo 和阶段提示。运行时、评审、Skill 补充、技术选型等扩展亦有按需提示。
`extensions.optional_skips` 只隐藏允许跳过的提示，已配置扩展仍要通过验证，
缺少验证阶段也仍会在问题列表中出现。验证阶段的执行与受保护交付仍各自走正式入口。

`forge init <dir>` 成功后的 JSON 和 Doctor JSON 均提供相同的 `hooks_trust` 字段。
`checked: false` 表示状态未知；`checked: true` 时 `trustedCount < totalCount` 表示有未信任的 handler，
JSON 的 `hint` 和 Doctor 文本均提示恢复步骤。这项信任诊断独立于命令退出状态。计数未逐项核对当前 handler 或其内容。
如果刚在已有 Codex 会话中初始化工作台，当前会话无法发现新建的 `.codex/hooks.json`。
先退出，执行 `codex resume -C <dir> <session_id>`，或在实际工作台目录新开 Codex 会话。
再通过 `/hooks` 或 Codex Desktop Settings → Hooks 审查并信任 hooks，然后复查 `forge doctor --json`。
交接前始终实际核实当前 hooks 的信任状态。已安装的 Hook 配置、本机 Codex 信任和某次工具调用实际触发 Hook，各有各的检查入口。

## 代码路标

- **安装输入与计划。** `kit.toml`、`templates/`、`src/workbench-ops/install.ts` 和 `install-plan.ts`。
  从首次骨架创建追到角色、Skill 及 CLI 的生成，再读 `managed-assets.ts` 的冲突判定与日志重放。
- **生效设置。** `src/workbench/config.ts` 解析实例与模型设置，`instance.ts` 编排扩展解析，
  `instance-verification.ts` 解析按 repo 的验证策略。CLI 位于 `src/cli/cli-workbench.ts`。
- **Skill 与诊断。** 从 `src/assets/skills.ts` 的 `planSkill`、`installedSkill` 分别进入生成和读取，
  用 `doctor.ts` 核对缺失项、摘要和来源漂移，沿 `instance-contracts.ts` 查公开扩展契约。
