# 12. 工作台配置、扩展与按需活地图

同一个订单筛选任务可能涉及前端、服务和独立验收仓，各仓的测试入口与交付门槛都不同。工作台把这些差异记录为实例配置，Agent 查询有效规则后才能选择正确的验证环境与交付方式。本章说明如何建立实例、维护规则并按需了解目标仓。

## 初始化、同步与信任

`forge init` 创建缺失的私有骨架，再根据套件中的 `kit.toml`、模板和私有设置生成受管资产。按[三分钟上手](../00-start/quick-start.md)登记磁盘上的仓库，工作台据此识别仓归属和任务范围。

```mermaid
flowchart TD
    Kit["套件清单与核心骨架"] --> Plan["受管安装计划"]
    Private["实例私有配置与素材"] --> Plan
    Plan --> Managed["受管文件与安装锁"]
    Managed --> skill["安装后的 skill 与角色"]
    Private --> Query["运行时实例查询"]
    skill --> Query
    Managed --> Doctor["Doctor 诊断"]
    Private --> Doctor
```

Codex 在会话启动时发现 Hooks（生命周期事件上的检查程序）。如果在已运行的 Codex 会话内首次初始化，应退出该会话，从工作台重新启动，或执行 `codex resume -C <dir> <session_id>` 恢复。通过 `/hooks` 或 Codex Desktop Settings → Hooks 审查并信任新建的 Hook，再执行 `forge doctor --json` 查看 `hooks_trust`。

`checked: false` 表示信任状态未知，`checked: true` 且 `trustedCount < totalCount` 表示有处理器尚未受信。分别核实安装、Codex 信任和实际 Hook 触发，并审查处理器身份与内容。Doctor 的 `issues` 含错误时 `ok` 为假，命令非零退出，信任诊断独立于该退出状态。

`forge sync <dir>` 依据 `.workbench/kit-lock.json` 的上次摘要与磁盘内容、待发布资产逐路径比较。曾纳管且未漂移的文件可更新或退役，符合新计划的文件可直接纳管。本地修改或未纳管文件占用目标时报告冲突，先保存修改、迁移长期定制再同步。

| 文件归属 | 代表性文件 | 来源 |
| --- | --- | --- |
| 受管入口 | `AGENTS.md`、`.codex/hooks.json`、`.codex/config.toml`、`.workbench/bin/` | 套件与安装计划 |
| 受管 skill 与角色 | `.agents/skills/`、`.codex/agents/` | 核心 skill、模型档位及私有定制 |
| 私有配置 | `AGENTS.local.md`、`.workbench/workbench.yaml`、`.workbench/models.toml`、`.workbench/ship-policy.yaml` | 操作者 |
| 工作材料 | repo card、领域卡、规格、runs、账本 | 对应工作流程 |

同步保留已有私有配置；退出受管计划的文件若已修改也会保留并报告。验证声明在下一次解析时生效，角色或已安装 skill 内容随 `forge sync` 更新。安装和同步通常尝试登记本地 Observatory，详见[观测台](observatory.md)。

## 实例配置与扩展契约

当多个仓共享规则时，可以在全局定义默认验证入口，再为服务仓选择独立测试环境。扩展是一组经过校验的配置契约，用于表达这类实例和仓级差异。

`workbench.yaml` 的 `name` 和 `git_org` 记录实例及组织，`repos` 初始为 `[]`，同址根仓登记为 `.`，并列仓用其工作台相对路径。`ledger.enabled` 默认为 true，`retention_days` 默认 90，仅供 `prune --runs-only` 和 `--audit-traces-only` 使用，账本清理需另传 `--before <days>`。`guard` 默认保护 `main`、`master`，生产目标初始为空，由实例声明。

账本配置还声明 `exempt_max_files: 3`、`exempt_max_lines: 40`、`exempt_allowed_globs` 和 `protected_code_globs`。当前 `ledger exempt` 登记不执行文件数、行数或路径检查，这些配置值不能作为已执行豁免校验的证据。

`forge instance contract --json` 列契约目录，`forge instance contract verification --json` 查看特定契约的字段、示例与检查规则，无须先初始化。`forge instance list --json` 列出实例条目，`forge instance show <kind> <id> --json` 查值及来源，未配置的默认项可能不在列表。

| `extensions` 根键 | 用途 | 查询（默认为 `forge instance show`） |
| --- | --- | --- |
| `actions` | 全局动作 | `action <id>` |
| `stages` | 全局阶段 | `stage <id>` |
| `verification` | 验证计划及仓级覆盖 | `verification default` |
| `delivery` | 交付终点与阶段 | `delivery default` |
| `review` | 评审角色与路径规则 | `review default` |
| `security` | 全局和仓级独立防护边界 | `security <repo>` |
| `runtime` | 只读运行时绑定 | `forge rt list --json` |
| `pr_template` | PR 标题与正文规则 | `pr_template default` |
| `commit_policy` | 提交主题规则 | `commit_policy default` |
| `tech_stack` | 按仓技术选型 | `tech_stack <repo>` |
| `engineering` | 工程约束与偏好 | `engineering <repo>` |
| `runs_cleanup` | 运行材料清理 | `runs_cleanup default` |
| `skills` | 核心 skill 定制 | `skill <id>` |
| `optional_skips` | 抑制获准的可选提示 | `forge doctor --json` |
| `harnesses` | 跨会话共享验证脚手架 | `harnesses <repo>` |

未知扩展根键会被拒绝。`failure_parser` 和 `skill_addenda` 是契约名，分别在 `stages` 与 `skills` 内配置。Doctor 的 `extension_hints` 给出缺失项、适用范围和契约命令，`optional_skips` 只抑制允许的提示，既有配置仍须接受校验。

### 验证动作、阶段和脚手架

订单查询的静态检查与业务测试可以分别声明，并规定先后关系。验证动作描述如何运行程序，阶段描述何时运行及所需前置结果。

动作定义 `purpose`、参数数组 `argv`、工作目录 `cwd`（默认 `.`）和依赖文件 `inputs`。准备动作直接出现在 `verification.prepare`，验证动作先绑定阶段再加入计划。示例以有相应 Bun 脚本的登记根仓为前提。

```yaml
extensions:
  actions:
    staticCheck: {purpose: verify, argv: [bun, run, check]}
    affectedTests: {purpose: verify, argv: [bun, run, test-affected]}
  stages:
    staticCheck: {action: staticCheck}
    affectedTests: {action: affectedTests, depends_on: [staticCheck]}
  verification:
    environment: worktree
    stages: [staticCheck, affectedTests]
    fail_fast: false
```

`depends_on` 声明直接依赖，计划须按依赖顺序排列并且无环。`when_globs`、`exclude_globs` 限定变化路径，删除和重命名两端均参与匹配，动作输入或依赖变化也可触发阶段。`always: true` 令阶段始终满足选取条件，`flaky_retries` 默认为 0，最多为 2，仅适用于正常非零退出的重试。

验证环境默认为 `worktree`，使用干净工作树现有依赖；`isolated` 则顺序执行 `prepare`。`timeout_ms` 全局默认 120000，独立阶段时限优先，命名计划 `profiles` 和仓级声明可改变执行设置。仓级字段缺失时继承，`prepare: []` 与 `required_profiles: []` 显式清空相应全局列表，仓级 `stages` 使用非空列表整体替换。

共享脚手架 `extensions.harnesses` 登记稳定的验证入口、覆盖仓库、setup/stage/teardown 生命周期、漂移策略和清理保证。动作或阶段声明 `required_fixture_env` 后，验证须用 `--fixture-env` 绑定可读普通文件。Doctor 会诊断粗粒度超时、缺少路径过滤及缺少共享脚手架的证据要求；这些声明与正式回执的关系见[验收体系与增量验收](../02-workflow/incremental-acceptance.md)。

### 工程规范与实例偏好

服务仓开发者需要遵循同一套权限和持久化契约，独立质量评审也需要取得同样的有效规则。实例的工程规范使这种约束可查询，并允许各仓根据实际技术惯例补充规范。

默认工程规范来自受管参考 `.agents/skills/feature/references/default-engineering-standards.md`，包含 Engineering Invariants（工程不变量）、Implementation Preferences（实现偏好）和 Baseline Conventions（基线约定）。七条不变量约束单一权威状态源及推导、状态所有权、依赖方向、显式失败、外部契约、信任边界、资源生命周期。六条实现偏好指导初版结构，基线约定遵循目标仓已有工具和契约。

`extensions.engineering` 先应用内置清单，再应用全局设置，最后分别叠加各仓设置。不变量仅接受 `{id, rule}` 追加，禁止 `disabled` 字段、内置 ID 重用和仓级覆盖全局不变量。偏好可用 `disabled: true` 关闭并保留原文，`disabled: false` 恢复原文或附带新规则。

```sh
forge instance show engineering . --json
forge instance show engineering default --json
```

根仓用 `.`，全局用 `default`，同名仓用 `./default`。即使查询默认范围也会验证整个扩展，返回的 `value.invariants` 和 `value.preferences` 都包含 ID、规则及来源，偏好另有 `enabled` 字段。实现和质量评审以同一查询取得有效规则。

不变量与冻结规格始终优先，实现偏好可依实际语境或语言惯例直接偏离。`extensions.tech_stack.repos` 按仓配置技术选型中的 `id`、`when`、`prefer` 和可选 `avoid`，亦可引用工作台内规则文件。Tech Stack Check 的冻结选型、avoid 及偏离审批继续按原流程处理，见[规格与冻结](../02-workflow/spec-and-freeze.md)。

### 评审、安全与交付规则

涉及订单查询权限的仓可能要求额外的交付前防护核对，其他仓则按常规角色评审。实例可以决定所需角色、保护范围及交付终点。

`extensions.review` 按任务深度选择评审角色，再累计路径触发的角色，合法角色为 `business`、`quality`、`simplify`、`comments`。`extensions.security` 声明独立的交付前防护边界，`mode` 默认为 `none`，可设 `pre_delivery`。通过 `forge instance show security <repo> --json` 查询有效边界。仓级声明逐字段覆盖全局值，显式 `none`、`false` 和 `[]` 均有效，未知字段或仓键会被拒绝；见[独立评审](../02-workflow/review-and-security.md)。

`delivery` 默认终点为 `pr`、阶段为 `[ship]`，受保护的自定义交付阶段须引用独立只读 `observe` 动作。`runtime` 将 status、changes、logs、query、metrics 绑定到实际只读适配器，默认 `timeout_ms` 为 15000、`max_bytes` 为 32768、`max_lines` 为 200；凭据及适配器承担真实只读保障。`pr_template` 和 `commit_policy` 分别约束 PR 标题正文及提交主题，省略或清空 `repos` 表示所有登记仓，由 Guard 在适用命令上执行检查。

### 配置任务运行目录清理

开发过程中会积累临时检出、依赖和日志。任务关闭以后仍须保留验收报告等证据，因此清理策略按目录资格和保留规则选择可回收材料。

`extensions.runs_cleanup` 默认只启用 `manual`，通过 `forge ledger prune --heavy-runs` 预览终态任务的大型目录，使用 `--apply` 才删除。`min_dir_mb` 默认为 256，`warn_total_mb` 默认为 1024；全局与挂载仓的 glob 合并，仓级显式阈值取最大值，无仓声明时使用全局阈值。配置可用 `on_close` 清理刚关账任务，`before_verify` 或 `size_threshold` 则在总量严格越过警告阈值时处理符合资格的可回收目录。

`allow_active_task_cleanup` 默认为 false，显式启用后可用 `--active-caches` 预览 OPEN 任务缓存，默认 `keep_recent: 1` 保留最新缓存父组。`reclaimable_globs` 提供候选资格，`protect_globs`、已登记报告、记忆文件及活跃引用等形成保护范围。清理不跟随符号链接，删除前复查任务状态和路径身份，无法确认则保留。

### skill 定制如何进入安装计划

团队通常希望沿用核心流程，只为本地项目增加约定。操作者可通过私有补充文件声明这些约定，让 Agent 在读取受管 skill 时获得完整上下文。

用私有材料，经 `extensions.skills` 对核心 skill ID 选择 `prepend`、`append` 或 `override`。前两种合成补充 Markdown 与核心文档，覆写需提供同名 `SKILL.md`、非空描述和正文。引用的材料随安装计划复制，发生路径冲突时停止安装。

```yaml
extensions:
  skills:
    review:
      prepend: .workbench/skill-addenda/review.md
```

`kit-lock.json` 的 `managed_files` 逐路径记录 SHA-256，重复同步相同输入会保留文件内容和摘要。核心 `pr-triage` 的 `references/triage-playbook.md` 随 `SKILL.md` 安装，缺少该手册时同步会补入该资源。通过 `forge instance show skill pr-triage --json` 核实描述、正文、路径和来源，再沿正文中的相对路径读取资源。

## 按需活地图（Scanner 与卡片探针）

接手订单查询筛选任务时，先定位已有查询入口、权限判断、存储与验证方法。Scanner 是只读查找角色，配合 `forge apply` 的扫描输出和代码证据建立局部地图。Agent 读源码核实扫描线索，经操作者确认更新卡片。

```sh
forge apply --json
forge apply --repo service --focus src/orders --days 180 --json
```

扫描可提取目录结构、项目约定、工具声明、入口信号、持久化线索以及 Git 的热点与共同修改关系。仓卡记录仓库规则、入口和常用验证方式，根仓使用 `.workbench/root-repo.md`，并列仓使用 `.workbench/repos/<repo>.md`。关注某个业务域时再通过 `Domain Index` 连接 `.workbench/domains/<repo-slug>/<domain>.md`，领域卡用 `anchored_paths` 和 `last_verified_sha` 标识描述所核对的范围与提交。

```sh
forge apply check --repo service --domain orders --json
forge apply check --repo service --path src/orders/handler.ts --json
forge apply status --repo service --json
```

探针比较基线与当前提交的锚点差异。无提交差异时可沿用卡片，未提交修改另查。

| 状态 | 含义 |
| --- | --- |
| `UNCHANGED` | 基线可比较、锚点可用且提交端点无锚点内差异 |
| `CHANGED` | 锚点可用，但提交快照出现差异，需要重核描述 |
| `BROKEN` | 基线不可验证或无提交，或所有锚点已消失，需要重建 |
| `UNMAPPED` | 路径和任何活动卡的锚点均不相交，可按需局部扫描 |

Scanner 须给出路径与行号供核实。skill 建议每张卡控制在 120 行，Doctor 对超过 150 行的卡片给出警告并检查结构和索引。扫描得出的验证动作或敏感路径只是候选，应在核实项目约定并取得操作者授权后写回实例策略。

## 代码路标

- 安装、同步与信任诊断：`src/workbench-ops/install.ts`、`install-plan.ts`、`doctor-hooks-trust.ts`，定制资产见 `src/assets/skills.ts`。
- 实例扩展：`src/workbench/instance.ts`、`instance-engineering.ts`、`instance-verification.ts`、`instance-harnesses.ts`、`instance-security.ts`、`instance-runs-cleanup.ts`。
- 代码测绘：`src/apply/cli.ts`、`scan.ts`、`cards.ts`、`probe.ts` 及受管 apply skill。
