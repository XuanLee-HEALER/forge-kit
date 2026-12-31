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

完整的 15 项扩展、默认值、覆盖层级和匿名多仓配置见[实例配置与扩展契约](instance-configuration.md)。这里保留共同的配置读法。准备动作 ID 放入 `extensions.verification.prepare`，验证动作先绑定阶段，再列入验证计划。例如阶段 `affectedTests: {action: affectedTests, depends_on: [staticCheck]}`，全局 `fail_fast: false` 允许独立阶段继续执行。仓级验证列表整组替换；`when_globs`、`exclude_globs`、依赖、重试及独立时限属于阶段，`inputs` 属于动作。命名 profiles 与 required_profiles 及证据复用规则见[验证入口](../02-engine/verify-and-fixtures.md)。
变更输入、选择回执和有效跳过的判定见[阶段执行、回执与失效](../02-engine/verify-and-fixtures.md#阶段执行回执与失效)。
仓内接入及全量回退见[受影响测试](../04-operations/development-and-testing.md#受影响测试)。

```sh
forge instance list --json
forge instance show verification default --json
forge instance show skill review --json
forge instance contract verification --json
```

查询只解释当前声明；`instance run <stage-id>` 会实际执行。修改声明应按实际项目校准、经授权后生效，Skill 定制还需要 Sync。

## 独立防护边界配置

`extensions.security` 默认 mode none，支持全局与已登记仓按字段继承或覆盖，显式 none、false、[] 有效。
`extensions.review` 的深度角色和路径触发条件累计，业务评审核对冻结承诺及兼容性，质量评审核对实现和工程约束。
独立防护按实例或实质任务声明启用，详见[独立交付前防护核对](../02-engine/review-model.md#独立交付前防护核对)和[配置章](instance-configuration.md)。

## 工程规范与实例偏好

默认规则来自 `.agents/skills/feature/references/default-engineering-standards.md`，依次为 Engineering Invariants、Implementation Preferences、Baseline Conventions。
EI-01 要求同一事实具备单一权威写入源，同时要求回答同一业务或状态判定的不同入口、模式及投影共用权威推导和准备主干。
先应用内置清单，再应用全局设置，最后分别叠加各仓设置。不变量仅接受 {id, rule} 追加，禁止 disabled 字段、内置 ID 重用及仓级覆盖全局不变量。
偏好用 `disabled: true` 关闭并保留原文，`disabled: false` 恢复原文或附 rule 更新。
查询默认范围也会验证整个扩展。不变量与冻结规格始终优先，实现偏好可依实际语境或语言惯例直接偏离；已有 Tech Stack Check 的偏离审批继续按原流程处理。
完整字段及示例见[配置章](instance-configuration.md#工程规范与实例偏好)。
实现与评审通过同一入口读取当前仓规则，[角色判定详见评审模型](../02-engine/review-model.md#工程约束在评审中的适用)。

## 配置提交主题策略

`extensions.commit_policy` 是全局策略，repos 为适用仓列表，配置后由 Guard 检查提交主题。详见[配置章](instance-configuration.md#提交主题和-pr-模板)。

## 配置任务运行目录清理

`extensions.runs_cleanup` 的全局与挂载仓 glob 合并，显式仓级 min_dir_mb 取最大值，无仓声明才取全局阈值。
`reclaimable_globs` 只提供候选资格，清理仍核对证据、活动引用及删除前身份。
`forge ledger prune --heavy-runs` 预览终态运行目录；启用活动缓存清理时可用 `--active-caches` 预览。
详细触发、保护与保留规则见[配置章](instance-configuration.md#配置任务运行目录清理)。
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

本版计划先解析配置和 Skill 及其 reference，再渲染骨架和角色。若从带源码的套件 checkout 安装，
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
会在 `verification` 诊断中提示延迟到 `forge verify` 选定 SHA 后检查。Doctor 还检查现有已登记 checkout 中各默认和命名计划的 prepare、verify 动作声明 inputs，缺少或不可读时逐项给出警告。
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
