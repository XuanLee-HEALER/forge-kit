# 实例配置与扩展契约

同一工作台可以登记多个项目，各自有构建入口、验收范围和交付条件。实例配置描述这些差异，
由 CLI 解析后供验证、账本和 Guard 使用。修改实时策略与重新安装受管 Skill 的生命周期不同，
后者见[实例配置、Sync 同步与 Skill 定制](instance-and-sync.md)。

## 工作台配置结构与发现

`.workbench/workbench.yaml` 是私有输入，首次初始化补齐，Sync 保留已有文件。
`name` 是实例名称，`git_org` 为组织字符串；`repos` 为字符串列表，初始为空。
同址根仓登记为 `.`，并列仓使用工作台相对路径。引擎按规范路径归属仓库，存在的路径按 realpath 解析。
扫描发现的 repo 仍需登记。各扩展对仓键的校验不同，应使用规范名避免别名冲突。

| 顶层输入 | 职责和默认 |
| --- | --- |
| ledger | 启用默认 true，保留 90 天；豁免文件上限 3、行数 40，且需匹配 allowed globs、避开 protected code；详见[账本](../02-engine/ledger-and-evidence.md) |
| guard | 默认保护 main、master，生产主机及目标初始空列表；默认禁止共享工作树危险操作和账本直改，其他策略见 [Guard](../02-engine/guard-and-hooks.md) |
| extensions | 下表 15 个获准根键，未知根键拒绝解析 |
| 独立文件 | models.toml 配置模型和角色，ship-policy.yaml 配置交付保护（含快轨禁区），均位于 .workbench/ |

从工作台根运行：

```sh
export PATH="$PWD/.workbench/bin:$PATH"
forge instance contract --json
forge instance contract verification --json
forge instance list --json
forge instance show verification default --json
forge instance show action staticCheck --json
forge instance show stage staticCheck --json
forge doctor --json
```

contract 不需要初始化实例，显示配置样例、协议、不变量和检查步骤。list/show 读取条目的 kind、id、source 和 value。
上述 action、stage ID 在下文示例声明后可查。verification 的 default 对象含仓覆盖及 profile 声明，需按有效规则计算具体计划。
默认未声明的 review、pr_template、commit_policy、engineering、security 等可不出现在 list；
engineering/security 仍可 show 默认有效值。runtime 用 forge rt list --json 发现，optional_skips 由 doctor 生效，无对应 list/show 项。
failure_parser、skill_addenda 是契约名，分别配置在 stages 与 skills，扩展根键和契约分类有区别。

| 根键 | 作用域 | 查询入口（forge instance show，除注明外） |
| --- | --- | --- |
| actions | 全局动作 ID | `action <id>` |
| stages | 全局阶段 ID | `stage <id>` |
| verification | 全局、仓覆盖、命名计划 | verification default |
| delivery | 全局 | delivery default |
| review | 全局深度和路径规则 | review default |
| security | 全局与仓逐字段覆盖 | security [default 或 repo] |
| runtime | 全局 primitive | forge rt list --json |
| pr_template | 全局，适用仓列表 | pr_template default |
| commit_policy | 全局，适用仓列表 | commit_policy default |
| tech_stack | 仓键映射 | `tech_stack <repo>` |
| engineering | 内置、全局及仓规则叠加 | engineering [default 或 repo] |
| runs_cleanup | 全局及仓级候选规则 | runs_cleanup default |
| skills | 全局核心 Skill ID | `skill <id>` |
| optional_skips | 全局提示名列表 | forge doctor --json |
| harnesses | 全局 ID，覆盖已登记仓 | `harnesses [repo]` |

## 动作、阶段与验证计划

actions 定义命令的 purpose、cwd（默认 "."）、argv（非空字符串数组）、inputs（相对于动作 cwd 的文件列表）。
prepare 直接由准备列表引用，verify 绑定阶段；parse 只通过失败解析器引用；deliver（亦支持 delivery、deploy、deployment、ship、release、prod-write）用于交付；
observe 供只读运行时或交付观察。ID 全局唯一于各自命名空间，使用字母或数字开头，后续可带下划线、短横线。
验证和准备动作的 cwd "." 在目标 checkout 根执行，仓名开头的 cwd 映射到相应仓内；实例私有适配器使用其实际目录。
stage 的 options 追加在动作 argv 后。

| 阶段字段 | 约束 |
| --- | --- |
| when_globs、exclude_globs | verify 阶段非空 repo 相对 glob 数组，支持 *、**、?，路径至少满足包含且不被排除；删除及重命名两端都参与 |
| depends_on | verify 阶段的去重直接依赖 ID；必须在每个有效列表中先于依赖者，不能成环 |
| always | verify 阶段布尔默认 false，选中条件始终满足，完整验证时阻止整批复用 |
| timeout_ms | verify 阶段独立时限（正整数毫秒，最大 2147483647），省略则使用当前有效验证计划时限 |
| flaky_retries | verify 阶段整数 0–2，默认 0，仅成功启动且正常非零退出、无 termination 时追加尝试，失败日志保留 |
| failure_parser | verify 阶段引用 purpose: parse；完整脱敏日志经 stdin 输入，输出 version 1 的 failures JSON，契约 `failure_parser` |
| observe | 仅交付阶段可引用 purpose: observe 的独立动作，用于只读确认；受保护自定义交付阶段必填 |
| required_fixture_env | 动作或阶段的非空、去重夹具变量名数组；适用验证时用 --fixture-env 显式绑定可读常规文件 |

阶段未写入 include/exclude 条件时默认选中；声明 inputs、适用准备或依赖变化也能独立触发阶段。
依赖未选中、成功或有效豁免时满足依赖；未豁免失败阻塞下游。默认 fail_fast false，独立阶段继续。
输入、夹具缺失在隔离检出或准备前报错。Doctor 同时检查登记 checkout 的声明输入，缺失或不可读给警告，候选 SHA 的实际校验在 verify。
验证禁区检查实际 checkout 的文件及目录（含 ignored、untracked），准备前和执行或复用前均检查。

| verification 字段 | 全局默认和仓级规则 |
| --- | --- |
| environment | worktree，使用干净工作树现有依赖并跳过 prepare；isolated 顺序执行 prepare 后运行阶段 |
| prepare、stages、required_evidence | 默认 []，按字段继承，prepare 用 [] 清空，仓级 stages 必须是非空验证阶段序列；required_evidence 为非内置且不重复的证据类型 ID |
| fail_fast | false，仓级显式 false 可覆盖 true |
| timeout_ms | 全局默认 120000，仓级可覆盖；阶段时限依次取阶段显式值、所选 profile 显式值、仓级值、全局值 |
| prepare_timeout_ms | max(300000, timeout_ms)，可仓级覆盖，每个准备动作独立计时 |
| max_parser_input_mb | 4 MiB，可仓级覆盖，1–64 整数；原始失败日志与 waiver attachment 输入限制 |
| forbidden_paths、non_advanceable_globs | 默认 []，仓级整列替换（[] 清空）；前者阻止含匹配路径的实际验证，后者阻止匹配变更的证据递进 |
| max_concurrent | 仅全局，省略时不同任务/仓对无并发上限，设为正整数后超额等待 |
| failure_log_retention_days | 仅全局，默认 7，正整数 |
| profiles | 全局与仓按名称合并，同名定义整项替换；每个含非空 stages 及可选 environment、prepare、fail_fast、timeout_ms、prepare_timeout_ms |
| required_profiles | 默认 []，仓级整列替换，必须引用有效命名计划 |

profile 省略的字段继承当前仓的默认计划。交付就绪要求正常默认任务级完整验证和各 required_profiles 独立有效，
用 `forge verify --profile <name>` 选择命名计划。定向 `--stage` 选择阶段与传递依赖；
`--narrow-stage <stageId=reason>` 记录 meta.narrowed_stages，仍检查输入、夹具、禁区，不产生执行结果或继承源。
缩减只有独立有效的原始实跑证明同计划、因果输入时才满足就绪。详见[验证与夹具](../02-engine/verify-and-fixtures.md)。

## 共享验证脚手架与健康检查

`extensions.harnesses` 登记跨会话共用的验证入口、覆盖仓和生命周期，示例中的文件需由项目事先提供：

```yaml
extensions:
  harnesses:
    acceptance:
      repos: ["."]
      description: Shared acceptance fixtures and stage runner
      entrypoint: scripts/acceptance.ts
      lifecycle:
        setup: [bun, scripts/acceptance.ts, setup]
        stage: [bun, scripts/acceptance.ts, stage]
        teardown: [bun, scripts/acceptance.ts, teardown]
      drift_policy: forge-git-drift
      cleanup_guarantee: lease-manifest
      docs: docs/acceptance.md
```

ID 遵循实例 ID 规则，repos 为不重复的已登记仓，description 非空。entrypoint 和可选 docs 是受管理的可读相对文件，先查实例根；根内缺失时须在每个覆盖仓存在。绝对路径、父目录跳转及受管路径中的符号链接均拒绝。lifecycle 仅接受 setup、stage、teardown，至少一项非空字符串 argv，首项非空白。可选 drift_policy 为 `forge-git-drift`、`ancestor-and-diff` 或 `exact`，cleanup_guarantee 为 `lease-manifest`、`idempotent` 或 `manual`。

```sh
forge instance contract harnesses
forge instance show harnesses --json
forge instance show harnesses . --json
forge doctor --json
```

契约显示字段规则，show 显示有效声明及来源（可选仓筛选）。声明和查询不执行这些命令，不授予远端权限，也不能替代 required_evidence。生命周期与清理保证由项目脚手架实际兑现，治理方式见[自举开发](../04-operations/development-and-testing.md)。

`forge doctor` 的 `verification_hygiene` 为建议性诊断，按以下条件提示；正式验证及交付仍按原门槛判定。JSON 中每项包含告警类别 `code`、所属仓 `repo`、原因 `reason`、处理建议 `suggestion`；涉及具体阶段的告警另含 `stage`。

| code | 触发条件 | 处理 |
| --- | --- | --- |
| coarse_stage_timeout | 任一有效默认或命名计划至少有两个阶段，共用时限至少 600000 ms，且均未声明自身时限 | 测量每阶段实际耗时后配置 timeout_ms |
| unscoped_stage | 纳入任一有效计划的阶段同时缺 when_globs 与 exclude_globs | 测量选测范围并按职责配置路径过滤 |
| missing_harness_for_required_evidence | 仓默认 required_evidence 非空且无覆盖该仓的 harness | 登记共享入口和生命周期，提交实际必需证据 |
| recent_slow_or_timeout_stage | 最近 50 条工具 verify 的 EVIDENCE_CAPTURED 中，非复用且有退出码的实跑阶段实际超时终止或整数耗时至少 300000 ms，按 repo/stage 去重 | 查阶段日志，拆分慢测试或校准时限 |

## 匿名多仓示例

以下假设 api 使用 Go，web 使用 Bun，两仓均提供 scripts/check.sh，分别有 go.mod、go.sum 和 package.json、bun.lock，
web 还有声明的 test 命令。把 YAML 作为临时匿名实例的 workbench.yaml，先初始化并创建两个 Git checkout、核实脚本和锁文件。
示例说明策略解析；真实验证必须有自己的任务、候选 SHA、工具和完整输入。

```yaml
name: Example Workbench
git_org: example
repos: [api, web]
extensions:
  actions:
    staticCheck: {purpose: verify, argv: [sh, scripts/check.sh], inputs: [scripts/check.sh]}
    goDeps: {purpose: prepare, cwd: api, argv: [go, mod, download], inputs: [go.mod, go.sum]}
    goTest: {purpose: verify, cwd: api, argv: [go, test, ./...], inputs: [go.mod, go.sum]}
    webDeps: {purpose: prepare, cwd: web, argv: [bun, install, --frozen-lockfile], inputs: [package.json, bun.lock]}
    webTest: {purpose: verify, cwd: web, argv: [bun, run, test], inputs: [package.json, bun.lock]}
  stages:
    staticCheck: {action: staticCheck, always: true}
    goTest: {action: goTest, depends_on: [staticCheck], when_globs: ["**/*.go", "go.mod", "go.sum"]}
    webTest: {action: webTest, depends_on: [staticCheck], when_globs: ["src/**", "tests/**"], exclude_globs: ["src/generated/**"], flaky_retries: 1}
  verification:
    environment: isolated
    fail_fast: true
    stages: [staticCheck]
    prepare: []
    forbidden_paths: ["local-cache/**"]
    non_advanceable_globs: ["migrations/**"]
    profiles:
      acceptance: {stages: [staticCheck]}
    required_profiles: [acceptance]
    repos:
      api:
        stages: [staticCheck, goTest]
        prepare: [goDeps]
        profiles:
          acceptance: {stages: [staticCheck, goTest], timeout_ms: 180000}
      web:
        stages: [staticCheck, webTest]
        prepare: [webDeps]
        fail_fast: false
        required_profiles: []
        non_advanceable_globs: []
  security:
    mode: none
    repos:
      api:
        mode: pre_delivery
        exposure: Internal HTTP API
        auth_boundary: API owns authorization
        untrusted_inputs: [HTTP requests]
        assets: [Project records]
  engineering:
    invariants:
      - {id: local-validation, rule: "Validate input at domain boundaries."}
    preferences:
      - {id: IP-03, disabled: true}
    repos:
      api:
        preferences:
          - {id: IP-03, disabled: false}
  tech_stack:
    repos:
      web:
        - {id: project-test, when: "Adding tests", prefer: "Existing Bun test entry", avoid: ["Second test runner"]}
  runs_cleanup:
    reclaimable_globs: ["**/cache"]
    protect_globs: ["**/reports"]
    repos:
      api: {min_dir_mb: 128, protect_globs: ["**/go-report"]}
      web: {min_dir_mb: 512, reclaimable_globs: ["**/.cache"]}
```

api 的默认与 acceptance 都需要 staticCheck、goTest；后者超时 180000。web 默认先 staticCheck 再 webTest，
fail_fast false，required_profiles 清空，所以无需 acceptance 回执（仍可显式运行继承的命名计划）。
两仓均继承 forbidden_paths；web 清空非推进规则。prepare 的项目差异分别通过已登记动作 ID 表达。
读取 `forge instance show verification default --json`、`forge instance show security api --json`、
`forge instance show engineering api --json`、`forge instance show tech_stack web --json` 交叉检查；
再用 `forge doctor --json` 查看实际 checkout 的输入和工具诊断。上述有效值为解析规则推导。使用临时匿名 checkout 核对时，instance show/list/contract 均返回 0；Doctor 返回 ok: true，提示候选文件检查延迟与 repo card 尚未建立。此检查只验证声明和诊断，不产生验收回执。

## 工程规范与实例偏好

默认工程规范的受管来源是 `.agents/skills/feature/references/default-engineering-standards.md`。
它依次定义工程不变量（Engineering Invariants）、实现偏好（Implementation Preferences）和基线约定（Baseline Conventions）。
硬约束涉及权威状态、所有权、依赖方向、失败语义、外部契约、信任边界和资源生命周期；
实现偏好用于选择合适的初版结构，基线约定继续遵循目标仓的工具、命名、测试和命令契约。
源码中的 `src/workbench/engineering-defaults.ts` 直接导入 Core 的 Markdown 参考并解析内置规则，源码入口与构建产物共用该来源；安装时同一参考作为受管资产分发。即使实例未配置扩展也能查询七条不变量及六条启用偏好。
EI-01 同时约束权威写入与权威推导。每一业务或运行事实只有一个权威写入源，缓存、视图及副本单向派生，禁止独立双写分叉；多入口、多模式、预演与实跑、投影回答同一业务或状态判定时必须共用权威推导和准备主干，禁止平行复制流程再靠测试补齐。EI-02 至 EI-07、六条偏好及全局与仓级叠加契约继续适用。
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

## 评审、独立防护和技术选型

review 全局配置 required_roles，以 full、targeted（旧别名 light，不能同时写）按任务深度要求角色。
role_triggers 每条声明 role、非空 globs 及可选 repos 仓限定列表。命中规则与深度要求累计，
合法角色为 business、quality、simplify、comments。business 核对承诺及兼容，quality 核对实现和工程约束。
security 单独进行交付前防护，review 里不能填 security。未配置 review 时使用账本的既有评审要求。

```yaml
extensions:
  review:
    required_roles: {full: [business, quality], targeted: [quality]}
    role_triggers:
      - {role: comments, globs: ["docs/**"], repos: [api, web]}
```

security 支持逐字段全局与规范仓键覆盖。mode 为 none（默认）或 pre_delivery；
exposure、auth_boundary 提供非空字符串（省略默认空），multi_tenant、agentic 为布尔（默认 false），
untrusted_inputs、assets、out_of_scope 为非空字符串项数组（默认 []）。
显式 none、false、[] 替换相应全局值；数组整组替换，剩余字段继承。未知仓、未知字段、null 或非法类型都拒绝，
即使查询另一仓也验证整个扩展。无配置仍可查 `forge instance show security --json`。
全局/仓同名 default 时，第一项为全局，后续为仓，用 ./default 查同名仓。
实际 mode pre_delivery 或实质任务 Security Boundary 启用独立防护；边界应与操作者明确。参见[评审模型](../02-engine/review-model.md)。
Tier 0 文档/配置按影响核验，Tier 1 产品代码零差异且仅测试、夹具或验证辅助时审断言是否弱化、验影响项，有有效实跑证据才继承产品阶段；
Tier 2 产品代码变化审验受影响契约。该分级独立于 standard/partitioned 评审规划。

`tech_stack.repos.<repo>` 可用规则数组，或 {file, rules} 引用工作台内 YAML（数组或 rules 映射），
文件规则先于行内规则。每条必需 id、when、prefer，可填非空 avoid 列表和 ref；同仓 ID 唯一。
文件须可读，相对路径禁止符号链接和父路径穿越。满足路径限制的未登记仓键也可解析，但冻结只检查挂载仓规则。
用 `forge instance show tech_stack web --json` 检查；无规则仓查询失败。Tech Stack Check 的 USE、N/A、DEVIATE
须各规则逐项声明并给理由，DEVIATE 需操作者同意和决策记录，冻结后按修订流程处理。
详见[规格与冻结](../02-engine/spec-and-freeze.md)。

## 提交主题和 PR 模板

pr_template 和 commit_policy 的 repos 是适用仓列表，省略或 [] 为所有已登记仓。策略在 Guard 的 PreToolUse 生效。

```yaml
extensions:
  pr_template:
    repos: [api]
    title_pattern: '^(feat|fix|docs): .+'
    required_headings: ["## Summary", "## Changes"]
    ordered: true
    disallow_draft: true
    guidance: Write the change and its impact.
  commit_policy:
    repos: [api, web]
    subject_pattern: '^(feat|fix|docs): .+'
    max_subject_length: 72
    guidance: Use a descriptive English subject.
```

PR 规则至少设置 title_pattern、required_headings 或 disallow_draft true 之一。
ordered 默认 true、disallow_draft 默认 false；标题为 JavaScript 正则，
要求的 Markdown 标题唯一且段落有围栏外正文。Guard 对 gh pr create/new 检查必填项，edit 只检查提供的受控字段。
目标优先 -R/--repo，其次 GH_REPO，再用命令目录定位登记 checkout；显式目标须唯一匹配本地 origin 的主机、组织及仓名。
目标不明确或不在适用仓范围时跳过此模板检查，仍需按实际目标核实交付保护。--help、create/new --dry-run 例外。
正文文件须在工作台或目标 checkout 内，可读常规文件，最多 256 KiB，使用字面路径，先独立写入再调用。
有正文要求时不能用 stdin，不能仅靠 --fill 等自动填充。

提交规则至少提供正则或 max_subject_length（整数 1–500，按 Unicode 码点计数），两者同时存在则均须通过。
Git -C、--git-dir 和命令目录确定归属，linked worktree 沿用对应仓。Guard 检查所有 agent 的提交命令，
包括子 agent，字面 -m/-F（或长选项）提供主题，文件要求与 PR 正文文件相同。首条非空白且非注释行是主题。
--help、只读查询、--no-edit 复用既有消息以及 Merge、Revert、fixup!、squash! 前缀主题是已有例外。
--no-verify 不取消 Guard 检查。查 `forge instance contract pr_template` 和 `forge instance contract commit_policy`，
用 list 或 `show <kind> default` 看适用仓。

## 只读运行时、交付与技能

runtime 全局按 status、changes、logs、query、metrics 绑定 observe 动作，changes 有内置实现。
read_only_guarantee 取 ro-credential、ro-rbac、ro-endpoint、fixed-ro-subcommand 或 unverified（默认）。
默认 timeout_ms 15000、max_bytes 32768、max_lines 200；最大分别 60000、131072、1000。
真实适配器及凭据落实只读保证，声明本身不授予保证或权限；运行时没有验证输入锁。
用 `forge rt list --json` 查绑定和预算，`forge rt --help` 查选择项。

delivery 默认 endpoint pr、stages [ship]，全局声明。
自定义交付阶段绑定 purpose: deliver 的动作。受保护自定义交付阶段必须通过 `extensions.stages.<id>.observe` 引用独立的 purpose: observe 只读动作，其命令须与交付命令不同。仅配置交付动作即使通过实例解析，也无法正式登记该阶段；须补齐观察动作和阶段引用后重新登记。正式执行由审批及候选版本绑定约束。
local、push、pr 等终点的判定与自定义交付见[交付与 Ship](../02-engine/delivery-and-ship.md)。
用 `forge instance contract delivery` 核对协议。

skills 全局按核心 Skill ID 选择 prepend、append、override，源文件及相对资源由 Sync 合成安装，
不产生执行权限。见[Skill 定制](instance-and-sync.md#skill-定制如何进入安装计划)，契约名为 skill_addenda。
`forge instance show skill review --json` 核对已安装正文及来源。

## 配置任务运行目录清理

runs_cleanup 的全局 warn_total_mb 默认 1024 MiB、min_dir_mb 默认 256 MiB，均为正整数。
extra_globs、reclaimable_globs、protect_globs 默认 []，仅接受相对于任务 runs 目录的 POSIX glob（Bun.Glob.match）。
仓级只允许 min_dir_mb 与三组 glob；挂载仓与全局 glob 分别合并去重，
显式仓级阈值取挂载仓中的最大值，无显式仓值才取全局。示例两仓同时挂载时阈值 512，只有 api 时为 128。
显式匹配可以选择任意大小文件或目录；候选资格仍受证据保护及当前活动引用限制。

| 全局字段或触发 | 默认或行为 |
| --- | --- |
| allow_active_task_cleanup | false，显式 true 才考虑 OPEN 缓存 |
| keep_recent | 1，非负整数，仅对 OPEN 任务按缓存 run 父组保留最新组，嵌套匹配归属外层组；终态清理不适用 |
| triggers | ["manual"]，[] 禁用触发；manual、on_close、before_verify、size_threshold |
| manual | ledger prune --heavy-runs 预览终态，--active-caches 预览获准 OPEN 缓存；--apply 才删除 |
| on_close | 关账成功后清理刚关闭任务的终态候选 |
| before_verify、size_threshold | verify 前总 runs 体积严格超过 warn_total_mb 才清理 eligible tasks 的 reclaimable_globs；自动失败 stderr 警告 |

内置候选包括克隆、node_modules、大型仅含临时材料的目录。保护包括 protect_globs、
注册事件的 report_path、顶层 memory.md 及活跃工作引用。生命周期、活动模式和手动 reclaimable 候选还保护 memory.md、*.log、
handoff*.md、acceptance*.md、receipt*.md。匹配目录内含受保护对象时目录保留，安全子项仍可符合独立规则。
扫描和删除不跟随符号链接，注册证据的链接路径及目标会一并受到保护；删除前复查任务状态与候选身份，
无法确认时保留。清理不改账本。预览同时报告保留项、失败及字节数。
具体操作见[运行目录清理](../04-operations/cli-and-troubleshooting.md)；
查 `forge instance contract runs_cleanup`、`forge instance show runs_cleanup default --json`。

## 反例与校准

| 常见误配 | 正确做法 |
| --- | --- |
| verification.inputs、verification.when_globs | 移到 `actions.<id>.inputs`、`stages.<id>.when_globs`，使用 stage 引用该 action |
| review.repos.api 或 pr_template.repos.api、commit_policy.repos.api | review 使用 role_triggers 的 repos 列表，后两者使用全局 repos: [api] |
| prepare: [] 或 required_profiles: [] 期待全局继承 | 删除仓级字段才继承；显式空数组清空 |
| stages: [goTest, staticCheck] | 按依赖顺序 [staticCheck, goTest]，检查默认、每个仓和 profile |
| runs_cleanup.repos.api.allow_active_task_cleanup | 将活动缓存开关置于全局，仓级仅支持阈值及三组 glob |
| optional_skips: [verification] 或期待跳过校验 | 只允许 runtime、review、skill_addenda、failure_parser、tech_stack、pr_template、runs_cleanup，且只抑制可选提示；修正配置并重查 doctor |

用 [$apply 地图](living-map.md)从实际项目清单、锁文件、CI、脚本和 repo card 推导动作，检查声明输入、
阶段依赖、include/exclude、默认和命名计划及验证禁区。获准修改配置后复查有效声明与 Doctor；
验证策略、SHA 或因果输入改变会影响证据资格，必要阶段重新实跑。

## 代码路标

- `src/workbench/config.ts`、`instance-config.ts` 定义实例结构和扩展白名单，`instance.ts` 汇总有效配置。
- `src/workbench/instance-contracts.ts`、`src/cli/cli-workbench.ts` 管理公共发现入口；`instance-actions.ts`、`instance-verification.ts` 解码命令、阶段和验证计划。
- `src/workbench/instance-policy.ts`、`instance-security.ts`、`instance-engineering.ts`、`instance-pr-template.ts`、`instance-commit-policy.ts`、`instance-runs-cleanup.ts`、`runtime-config.ts` 分别持有领域配置验证。
- `src/workbench-ops/doctor-verification.ts` 核对声明输入，`src/ledger/maintenance/runs-lifecycle.ts` 按触发规则清理。
