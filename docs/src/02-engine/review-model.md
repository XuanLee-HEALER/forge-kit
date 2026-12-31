# 固定版本评审与覆盖区间模型

一个导出接口的首轮评审可能看过参数校验，修复提交又调整了调用入口。
交付时，单独一条“修复已通过”的记录无法说明整项改动都经过独立核对。
评审证据要能回答谁审了哪一段差异，这段差异能否接到任务基线，旧的阻断又怎样解除。

Forge 按 repo 和分支固定任务基线、被审的提交端点、交付候选以及冻结轮。
readiness 在消费证据时按角色拼接区间，并单独核对尚未处置的意见。
同一角色复核局部修复可以保留首轮工作，也能留下每一段实际读过的差异。

本章描述 v0.13.33 的分层评审与覆盖判定。

## 固定输入、角色和会话

派发前先查 `forge ledger reviews <task-id>`，核对挂载 repo、分支、原始任务基线、冻结规格、
候选 HEAD、历史报告的原始范围和未决项。任务书提供 repo 路径、分支、固定 `base` 与 `head`、冻结规格、
历史摘要和报告路径，便于审稿人从 Git 对象读实际差异，再沿公开入口追查影响。

| 登记角色 | 原生 Codex 角色 | 主要核对对象 |
| --- | --- | --- |
| `business` | `reviewer-business` | 已冻结的业务承诺、调用方可观察结果、异常与存量兼容 |
| `quality` | `reviewer-quality` | 实现正确性、失败恢复、重试、并发、持久化、测试及冻结的技术选型 |
| `simplify` | `reviewer-simplify` | 多余状态和抽象、重复工作、热路径 I/O、规模与资源生命周期 |
| `comments` | `reviewer-comments` | 消费方依赖的参数、默认值、返回值、错误与恢复步骤，及注释、示例、生成文档和实际行为的一致性 |

`business` 和 `quality` 都对照冻结范围与基线逐项核对用户可见改动，包括文案、提示、样式或类名、错误语义和默认行为。
规格与用例材料另外用 `reviewer` 审查，提交评审的四类登记角色以表中取值为准。
standard 默认派发策略计算出的必需角色，角色清单为空时选一个适用角色。
大型重构、性能专项或操作者要求时可追加 `simplify`，策略要求该角色时也须派发。

分诊命令读取固定的本地 Git 对象：

```sh
forge ledger review-plan "$TASK" --repo "$REPO" --branch "$BRANCH" --base "$BASE" --head "$HEAD" --json
```

省略端点时取任务基线和挂载分支的本地 HEAD。显式端点接受完整或无歧义 SHA，且须满足任务基线 ≤ base < head ≤ 本地 HEAD 的祖先关系。
计划按字面路径排序。删除按旧路径，其他按新路径归入顶层目录，根文件归 `.`。重命名计一个文件，角色按两端路径触发。
二进制计入文件数，行数不可计，行数合计使用已计量项。文本和 JSON 均展示总数、手写数、手写增删、分组、排除样例和省略数。
手写文件数达到 30 或手写增删合计达到 1500 行时进入 `partitioned`，其余为 `standard`。

规模排除精确文件名 `bun.lock`、`bun.lockb`、`package-lock.json`、`npm-shrinkwrap.json`、`pnpm-lock.yaml`、`yarn.lock`、`Cargo.lock`、`go.sum`、`go.work.sum`、`Gemfile.lock`、`Pipfile.lock`、`poetry.lock`、`pdm.lock`、`uv.lock`、`pylock.toml`、`composer.lock`。
普通文件位于 `generated/`、`__generated__/`，或文件名匹配 `*.generated.*`、`*.gen.*`，也计为排除。
blob 开头 8192 字节内的前导注释可提供 `@generated`，或同时含 `DO NOT EDIT` 和明确生成来源的标记。新增检查新端，删除检查旧端，修改和重命名两端都须符合；其余计作手写。
角色策略以完整差异路径计算。锁文件、生成内容以及重命名两端均可触发。

### 按实际影响分档

除强制门槛，因果输入改变或缺少有效通过证据时才实跑受影响部分。此处的 Tier 与后文按差异规模决定的 standard / partitioned 派发方式是两个维度。

| 影响档位 | 适用条件与检查 |
| --- | --- |
| Tier 0 | 仅文档或配置，按真实影响核对。 |
| Tier 1 | 产品代码零差异且仅改测试、夹具或验证辅助；执行轻量质量评审，核对冻结断言与覆盖未弱化，验证受影响部分，继承有原始有效证据的产品阶段。 |
| Tier 2 | 产品代码变化，独立评审及验证受影响的公开契约。 |

各档仍满足必要角色、覆盖、冻结及交付门槛。不得将改变产品行为的修复归为验证辅助，也不得凭档位免除任务级完整验证。具体验证证明见[命名计划与显式缩减](verify-and-fixtures.md#命名计划与显式缩减)。

### 编码前的规格评审

独立 `reviewer` 读取已确认 SSOT、各自待审的派生规格和适用的脱敏真机探测证据，按真实入口与现有代码核对技术规格三问。

- 多入口、多模式回答同一业务或状态判定时，是否共用准备与权威推导主干？
- 新增逻辑是否沿职责拆出独立协作者，避免巨型闭包或中心函数继续累积状态分支？
- 存储和依赖所有权是否得到尊重，调用是否通过公开领域接口，避免直接查询数据库或访问内部状态？

Live Contract First 要求技术规格的参数、载荷和错误边界与实际只读探测证据一致，测试规格明确真实入口的非交互真机门禁和可判定断言。缺少关键证据时单列缺口，按既有 incomplete 规则处理。状态机、账本、权限、计费及双模式能力的测试规格优先核对差分对拍或不变量、状态序列属性测试是否适用、断言能否区分错误实现以及关键组合边界是否覆盖。不适用项说明理由，风险分级及冻结条件沿用[规格独立派生](spec-and-freeze.md#独立派生与自动冻结)。

### 工程约束在评审中的适用

受管 `implementer` 在实施前、`reviewer-quality` 在评审时，均在任务书指定的工作台根执行
`forge instance show engineering <repo> --json`，默认范围用 `default`，名为 `default` 的仓用 `./default`。
若列表中有两个同名 engineering 项 `default`，首条为全局，后续为仓。
仅无命令环境时读取工作台中的受管默认工程规范
`.agents/skills/feature/references/default-engineering-standards.md`。
若查询失败（包括其他仓的配置非法），须报告并等待更正。
[配置和查询契约](../03-workbench/instance-and-sync.md#工程规范与实例偏好)说明全局与仓级规则的叠加。

工程不变量必须满足。质量评审依据 `risk-rubric.md`，结合真实入口、频次、信任边界和可观察损失评估违反不变量的影响，
符合 Must-Fix 标尺即阻断。启用的实现偏好用于初版实现，可因上下文或语言惯例直接偏离，无需 decide 或 amend。
单纯偏好偏离（包括实例改写偏好）最多提出非阻断建议或 Cheap-Fix，不登记 blocked、不计入熔断。
关闭偏好不作为审查规则。基线约定、冻结规格及 Tech Stack Check 的既有裁决和 avoid 约束继续适用。

### 原生派发与复核

按本轮各 `dispatch_ranges` 的 tier 和待审角色派发，核对 `pending_ranges` 与独立 `blockers`。`standard` 由 Root 直接并行派发；`partitioned` 只派 `review-controller`，需分片全审、大增量或有新跨片风险的范围由其统筹。controller 动态划分 2–4 个 Lane，按语义记录覆盖、交界和排除。
每片通常为 15–25 个手写文件。少量大文件可按符号或职责分片，超大范围分批覆盖。controller 同时派发全局 business、适用 comments、其他必需全局角色和各片 quality。
片区质量意见限定本片与一跳。controller 独立完成 Verification & Synthesis Pass，限于汇总证据、核对范围和身份、处理分片争议、交界和最终裁决，只为这些事项做极少量定点反证。禁止重做广度源码阅读、全片重扫、编写批量扫描脚本或直接接收原始媒体与大二进制载荷。证据不足时要求对应 worker 补齐。按角色返回证据、影响、可达条件、风险、取舍和覆盖缺口，没有足够证据的角色标为 `incomplete`。

Root 将原稿、唯一综合报告、角色分节及清单保存到 `.workbench/runs/<task-id>/review-lanes/<head>/<controller-uuid>/<round>/`。
清单记录 task、repo、branch、freeze_seq、base/head、角色、片区、父子 UUID、实际模型和 effort。各分节引用综合报告。
quality 分节列出所有质量 worker UUID，并以 controller UUID 作为登记会话。其他全局角色登记自身 UUID。覆盖默认模型或 effort 时按实际生效值登记。
同阶段复核按问题归属和实际差异选择会话处理增量、历史未决和跨片影响，按实际范围登记。首轮分片不绑定复核轮，本轮 standard 小增量无新跨片交互、无须重审基线时，Root 可直接唤回或派发对应待审角色逐一补齐实际缺口。

托管 Codex 配置启用 `agents.max_threads = 8` 和 `agents.max_depth = 2`。会话观察按 `parent_thread_id` 连接，
先索引 UUID 再还原多层边，重复记录按会话和原计费用量标识归并。历史树保留更深的层级，孤儿、歧义和环不会成为可跨任务的关系。

首次或重新派发时，用原生角色调用 `spawn_agent` 并显式指定 `fork_turns="none"`。审查在独立上下文中按任务书的固定输入只读进行。以最近一次有效 `PHASE_CHECKPOINTED` 为评审会话窗口边界，失败 checkpoint 不构成边界；无阶段模式保留普通评审窗口。同阶段 R1→R2 优先用 `followup_task` 续接已完成的对应会话，运行中用 `send_message`。有效签收后保存原稿和有效账本记录，关闭或退役旧 controller 及全部子评审、standard 直派会话。下一阶段按最新 review-plan 以 `fork_turns="none"` 新派 controller 或 reviewer，controller 同样新派子评审；只传递冻结规格、合法签收与处置摘要、证据位置及实际可登记范围，不复用旧 UUID、聊天历史及大载荷。保留合法签收前缀与历史未决。
多个角色通常并行，存在材料依赖时可串行。主会话保留实际可核验的原生会话 ID、派发和收稿时间及耗时，原样保存报告。
`review-record --session-id` 接受会话 UUID，拒绝角色路径。
显式 `FORGE_CODEX_SESSIONS_DIR` 优先，否则依次使用 `FORGE_CODEX_HOME`、`CODEX_HOME` 或 `~/.codex`。
从 `sessions` 及同级 `archived_sessions` 查找对应 rollout。同一会话复核时只取最近一轮派发。可靠的起止事件可写入评审
`meta.started_at`、`meta.completed_at` 和 `meta.duration_ms`。离线缺少记录仍可登记，缺失时间不推算。
每轮修复后重新查 `forge ledger reviews <task-id>` 与 `forge ledger review-plan <task-id>`，按本轮各区间 tier、角色、覆盖缺口及独立 blockers 核对实际 H1..H2 差异，交付上次实际审到的 SHA、问题序号和修复差异。同阶段 partitioned 小修按未闭环 blocker 来源及 Lane 文件或符号归属只续接对应 reviewer-quality 分片和提出问题的全局角色；仅当修复触及其他分片文件或交界契约时增派受影响分片。已通过且未受影响的角色无需全量唤醒。依然须补齐实际未审增量、新增角色触发、水位重置和覆盖缺口，证据不足时补审或标 incomplete，禁止把未审范围登记为通过。
原会话不可接续时新开隔离会话补审实际缺口；规格修订推进目标仓角色水位时，该仓该角色全审任务基线至候选（已启用阶段签收时可从合法前缀末端起审）。
已审历史经操作者改写后，按修订和重冻流程从基线重新评审。

### 大载荷材料

音频、图像、视频、大型生成语料及同类大载荷先由实现/测试或构建完成确定性脚本检查，包括适用的批量 manifest、完整性、哈希/一致性、损坏检测、音文、OCR 和脚本核对，留下结论与证据定位。评审消费结论和证据位置，禁止在单会话中批量输入原始或 base64 载荷。
直接抽检由对应 reviewer 子会话按关键、变更、边界分层选取小样本，记录样本选择及证据。多批次或跨阶段每批以 `fork_turns="none"` 新开独立短寿会话，批次结束退役，此特例优先于一般续接规则。抽检不能替代完整性检查，确定性检查缺口或原稿缺失标为 `incomplete`，原生角色、冻结验收和账本覆盖要求继续适用。

### 登记回执

```bash
forge ledger review-record "$TASK" --repo "$REPO" --branch "$BRANCH" \
  --role quality --base "$BASE" --head "$HEAD" --status pass \
  --report "$REPORT" --summary "$SUMMARY" --session-id "$SESSION_ID"
```

回执记录报告路径和原始字节的 SHA-256，绑定任务、repo、分支、固定提交范围、冻结序号、评审证据门槛、角色、会话、模型与 effort。
主会话按实际审过的范围逐份登记。
登记要求任务仍 `OPEN`、规格 `FROZEN`、范围处于任务基线之后且沿 Git 祖先关系前进，两端的树有差异，
报告的 `head` 与挂载分支当时的 HEAD 一致。
引擎核对版本关系和报告文件，报告的独立性、会话来源和文字判断由主会话核对。

`pass` 表示该角色通过实审范围。`blocked` 表示有必改项，登记必须附 `--risk L1|L2|L3`。
`incomplete` 表示关键证据缺失。`pass` 和 `incomplete` 须省略 `--risk`。
新流程登记 `blocked` 时还须传 `--open-issues Q-1,Q-2`，列全当前角色尚未闭合的稳定问题 ID。闭合项移除，续轮沿用 ID。逗号分隔、去除项首尾空白、按首次出现顺序去重，区分大小写。空值、空项、内部空白及控制字符均拒绝且不写事件。仅 blocked 可附此参数，旧调用省略仍兼容。

常规业务、质量和分片综合评审须说明合法业务或协议入口的可达条件、违反的冻结承诺、可观察损失与恢复成本。正常失败路径及承诺的非法输入拒绝仍须核对。内部不变量失守或可信上游已排除的状态可直接报错或拒绝（Fail-Fast）。虚构损坏数据与纯理论反例不得阻断。L1 对应预期操作或常见失败，L2 对应自然误操作，L3 限真实业务路径上的不可逆数据损坏、丢失或明确破坏冻结核心不变量等硬红线。安全加固统一进入下文独立交付前防护核对。
按系统声明的信任边界和冻结规格承诺的保证级别评审。尽力而为、近似或缓存出错即放行的软熔断计数偏差本身不构成硬计费、配额或权益错误。
另有实际硬损失时按受损承诺判断。仅缩短竞态或网络窗口、遗留其他窗口或转嫁用户重试的补丁未形成修复闭环，应停止叠加、注明统一治理层，并按实际损失交操作者裁决。

### 外部 PR 评审分诊

自 v0.13.13 起，`pr-triage` 在技能入口集中给出五条规则，并配有专属 `references/triage-playbook.md` 手册，可独立完成外部分诊。
固定仓、PR、目标分支及远端 HEAD，完整采集 review 正文和未解决线程，抛开外部严重度标签及渲染措辞。
先轻量核对真实入口与频次、承诺内最坏损失与自愈、修法是否根治且不转移问题、架构归属与成本副作用四关。
外部评论中仅构造可达的理论问题默认 Won't-Fix，真实 L1 缺陷及硬红线仍为 Must-Fix。
仅缩短窗口、保留其他竞态、把故障转嫁给用户，或属于跨存储及基线共有系统边界的当前 PR 局部修补，判 Won't-Fix 并说明统一治理归属。
独立陈述实际硬损失，处置有争议时交操作者裁决。实际收益明确、成本低且彻底闭合局部问题、无副作用的修法为 Cheap-Fix。
正常自愈且仅说明过严时优先 Doc-Only；当前代码已修复或评论误读当前代码时判 Invalid。
首轮只读给出建议，Won't-Fix、Invalid 同轮附回复草稿，然后暂停。后续修改与外发分别获准。

外部分诊的五类建议属于功能线程的裁决协议。内部 `review-plan` 按固定 Git 范围和策略选择独立评审角色，
内部评审的阻断登记、熔断、人工豁免和覆盖拼接继续按本章规则办理。实现改动后须按原风险深度完成适用的独立评审及验证，并核对新 HEAD。

## 独立交付前防护核对

常规评审和验证收敛后，交付前读取目标仓的 [生效防护边界配置](../03-workbench/instance-and-sync.md#独立防护边界配置)，并核对任务 SSOT 的实质声明。`extensions.security` 按全局与仓级生效配置解析，默认 `none`。配置为 `pre_delivery` 或任务有明确的 `## Security Boundary` 章节声明时启用；空标题、示例及纯说明不构成声明。默认 none 且无实质声明时跳过。启用后若缺具体核对目标，先与操作者对齐。

独立只读角色 `reviewer-security` 默认 Deep 档位，只在交付前运行一次。任务书限定候选 SHA、实际差异、已声明防护责任及现有证据。参照 OWASP ASVS 5.0、CWE Top 25 与 Trail of Bits 的差异审计范围和证据分级原则，按输入与注入防护、认证授权与多租户对象隔离、出站请求与反序列化、文件与路径、凭据与机密隔离五组核对已有控制责任和正常数据流；未涉及项标 N/A，仅涉及 Agent 或工具边界时参考 OWASP Agentic Top 10。标尺见 `security-rubric.md`。报告须注明适用前提及证据等级（已有实测、代码或契约可核对、证据不足），禁止漏洞发现或编制利用路径。

防护清单从 SEC-01 连续编号，逐项用白话列证据等级、前提、影响范围、修复选项和忽略后果；无事项须明确记录。操作者可一次自然语言回复选择修复、忽略或延期，未明确项继续待决。主控逐项用 `forge ledger decide <task-id> --key security:<编号> --summary "<选择、理由、报告指向>"` 按实际选择、理由及报告位置留痕。修复后重新取得有效常规评审与验证证据，报告仍绑定实际核对过的候选。清单不进入常规 blocked、开发熔断及 rw- 审批，不替代常规评审或解除其阻断。

## 角色如何由策略决定

可在 `.workbench/workbench.yaml` 声明任务深度对应的必要角色，以及按实际差异启用的额外角色。
下面的配置示例在接口描述发生变化时追加 `comments`。

```yaml
extensions:
  review:
    required_roles:
      full: [business, quality]
      light: [quality]
    role_triggers:
      - role: comments
        globs: ["**/openapi.*", "api/**/*.proto"]
```

`light` 是 `targeted` 的配置别名，两者不可同时声明。每个已配置的档位至少有一个角色。
派发清单按挂载 repo 计算，先纳入深度要求，再追加命中 `role_triggers` 的角色，同一角色只计一次。
每条规则需要有效角色和非空 `globs`。可选 `repos` 用来限制 repo，省略或为空则覆盖所有挂载 repo。
触发路径取自任务基线到交付候选的 Git 树差异。匹配 repo 内相对路径，以及非根 repo 带 repo 名前缀的路径。
同树提交不会触发规则。重命名按差异中的旧路径删除和新路径新增处理。

无斜杠的模式匹配各目录中的文件名，带斜杠的模式匹配完整相对路径。
`*` 和 `?` 在单一目录层内匹配，`**` 可跨目录，`**/` 也可匹配零层目录。
方括号及花括号按字面处理，多个后缀用多个模式声明。

查询 `forge ledger readiness "$TASK" --repo "$REPO" --json`，从 `bindings[].required_review_roles` 取得各 repo 清单。
例如按上述策略修改了 `api/v1/export.proto` 的完整模式任务，需要 `business`、`quality` 和 `comments` 都有连续覆盖。
`missing` 会报告缺失角色及触发路径摘要，缺证时命令退出 1。
角色字段缺失时先查 Git、配置和 repo 绑定诊断。空数组表示已完成角色计算且策略没有指定某个角色，仍需有一个角色完成覆盖。

## 同一角色怎样拼接增量

```mermaid
flowchart TD
    A["读取任务基线和交付候选"] --> B["核对 Git 对象和祖先关系"]
    B --> C["按角色评审门槛筛选回执"]
    C --> D["按角色汇集可用区间"]
    D --> E["连接端点相同的区间"]
    E --> F["沿祖先关系接受重叠区间"]
    F --> G["判定每个角色是否到达候选"]
    C --> H["核对失败条目的处置"]
    G --> I["输出覆盖缺口和评审结果"]
    H --> I
```

引擎先确认任务基线可解析且是候选的祖先，两端树存在非空差异。再按挂载记录、冻结绑定及各角色评审证据门槛筛选回执，
确认每段区间落在有效基线和候选之间。报告通过的区间可以参与拼接，已按规则解除的 `blocked` 区间也可计入。
已有子任务接收证据时，会另查绑定的来源与接收范围，再按覆盖图判定可组合的区间。

对一个角色，从任务基线开始维护可达端点集合。先按端点相接推进，再检查相交区间。
若某个已覆盖端点是区间终点的祖先，区间起点又是该已覆盖端点的祖先，就可以把区间终点加入集合。
新增端点会参与后续迭代。合并历史可以留下互非祖先的多个端点，因而集合保留所有已证明的端点。
到达候选代表该角色的覆盖完整，无法到达时报告遇到的缺口或尚未覆盖的尾段。

例如固定提交顺序为 `B → H1 → X → H2 → H3`，`B` 是任务基线，`H3` 是交付候选。

| 回执 | 登记范围 | 对 `quality` 覆盖的影响 |
| --- | --- | --- |
| `quality` 首轮通过 | `B..H1` | 从 `B` 可达 `H1` |
| `quality` 修复轮通过 | `H1..H2` | 端点相接，可达 `H2` |
| `quality` 后续复核通过 | `X..H3` | `X` 早于已覆盖端点 `H2`，借重叠区间可达 `H3` |
| `comments` 补充报告 | `H2..H3` | 只为 `comments` 提供这一段覆盖 |

若 `quality` 只有 `B..H1` 和 `H2..H3`，缺口在 `H1..H2`。别的角色通过该区间，也须由 `quality` 补证。
策略指定多个角色时，每个角色独立完成连续覆盖。无指定角色时，一个角色完整覆盖即可。
所有已启动角色的失败条目都要处置。缺失或不可读的对象、非祖先基线、空树差异等情形会报告问题。

启用 [Phase Checkpoint](phase-checkpoint.md) 后，账本先核对从任务基线开始的合法连续签收链，再按当前冻结检查有效签收末端至候选的剩余范围。amend 及重冻均保留有效签收前缀；显式 `phase pivot --invalidate-checkpoints` 可将其作废。无效签收不能组成覆盖。候选等于有效签收点时无需空差异评审，仍须检查未决项。重冻同 HEAD 时，即使[确定性验证阶段可继承](verify-and-fixtures.md#跨冻结的同-head-阶段继承)，当前各仓角色评审资格仍按适用的失效事件与证据水位计算。仅 A 仓 requirement 修订时，B 的水位、有效同 HEAD 回执和签收保留；B 后续新增提交仍需覆盖。多仓单仓微调用可重复的 `amend --repo <repo>`。任务汇总水位是逐角色最高值，单仓判断使用其实际水位。FAT 联调、PR 更新暂停点或下轮 amend 前，若全角色已通过且阶段和验证见证满足条件，建议签收以保存合法前缀。

### 通过报告如何解除旧失败

同一冻结轮的通过报告在 `--summary` 引用同角色的原失败序号，如 `#12`，并在报告正文给出复核证据。
只提交一个新的 `pass`，旧失败仍会保留在未决项中。

- `blocked` 可用核验修复的增量解除。若从原失败 HEAD 之后开始审，任务书和报告要说明跳过区间及核验依据。
  例如 `#12` 阻断了 `B..H1`，同一角色复核 `H1..H2` 后以 `#12` 引用登记通过，
  适用的 `B..H1` 随同新增的 `H1..H2` 参与拼接。
- `incomplete` 要在原会话扩大核验范围，覆盖原失败报告的完整区间并补齐所缺证据，再登记通过。
  例如 `B..H1` 缺少关键调用方材料，仅复核 `H1..H2` 无法解除缺证。

## 连续阻断与体积提示

`review-record` 另按任务、规范化 repo、分支和角色统计连续有效的原生 `blocked`，覆盖 L1、L2、L3 的任意组合。
从最近适用于该仓的 `SPEC_CONFIRMED` 或 `requirement`、`invariant` 范围的 `SPEC_AMENDED` 之后起算；局部修订及其确认保留无关仓的计数。无此边界的历史任务从首条登记起算。
同组 `pass` 清零，`incomplete` 不计。提交变化、`test_spec` 或 `tech_spec` 修订及 `--lock-tests` 重冻均延续计数。
当前轮带问题 ID 时，仅与紧邻上一有效 blocked 比较。交集非空才触发停滞，`circuit_breaker` 返回 `triggered: true`、`reason: convergence_stalled`、全部交集 `stalled_issues`、窗口实际轮数 `consecutive_blocked` 与 `latest_risk`。例如同组非 L3 问题依次 Q-1、Q-2、Q-2，仅第三轮因 Q-2 熔断。无上一轮、上一轮无 ID、问题全部换新或仅隔轮重现，均不据此触发。
当前轮省略 ID 则保留旧连续三轮规则，之前带 ID 的有效轮也计入，不生成虚构的交集。无效记录不计轮。
立即停止自动修补，交操作者审视上游抽象或范围边界。现有 L3 熔断独立判断。两者同时触发时，顶层显示通用原因，`l3` 保留独立触发及其轮数。历史评审的验收效力仍按原冻结边界判断。

两种熔断触发后均须等待操作者针对本轮明确批准继续。批准后，按实际授权选择唯一挂载及角色，如实记录授权原因，参数见 `forge ledger review-resume --help`。仅 OPEN 任务存在匹配且未重置的有效 blocked 记录时才能登记。无匹配、目标歧义或重复空转均拒绝。省略角色覆盖该挂载的全部角色，指定角色仅清该角色的两种熔断计数贡献。成功追加 `REVIEW_BREAKER_RESUMED`，后续评审从匹配恢复事件之后重新计数。代理不得自行放行。恢复保留全部历史评审及熔断回执，仍需解决未修阻断，接受风险走 `rw-` 审批。

例如，操作者明确批准当前 `app` 仓的 `topic` 分支由 `quality` 继续一轮修复后，据实填写授权原因。

```sh
forge ledger review-resume task-example --repo app --branch topic --role quality \
  --reason "Operator approved another repair round" --json
```

成功退出 0，stdout 返回完整账本事件；以下为 JSON 回执节选。

```json
{
  "task_id": "task-example",
  "seq": 8,
  "event_type": "REVIEW_BREAKER_RESUMED",
  "actor": "agent",
  "session_id": "13167761-d2bf-44e8-a44a-77f78fe07dd2",
  "repo": "app",
  "branch": "topic",
  "payload_json": "{\"branch\":\"topic\",\"previous_consecutive_blocked\":3,\"reason\":\"Operator approved another repair round\",\"repo\":\"app\",\"resumed_after_seq\":7,\"role\":\"quality\"}"
}
```

- `task_id`、`repo`、`branch` 确认本次恢复的挂载范围，`event_type` 标识恢复事件。`seq` 是新事件在任务中的序号，也是后续计数的重置边界。
- `session_id` 为本次写入会话，无可用会话时为 `null`。`actor` 为 `agent`，记录真实的写入者，操作者授权事实记在原因中。
- `payload_json` 是 JSON 字符串，读取外层 JSON 后需要二次解析（例如 `JSON.parse(event.payload_json)`）。其中 `repo`、`branch` 对应挂载，`role` 为选定角色（`null` 代表该挂载全部角色），`reason` 为去除首尾空白后的授权文本。
- `resumed_after_seq` 为选定范围内本次判定所依据的最新有效 `blocked` 事件序号。`previous_consecutive_blocked` 为恢复前该范围内各角色的收敛计数最大值与所选角色在共享 L3 计数中贡献之和，两者取大值。

普通文本模式返回新事件序号。两种模式均可通过 `forge ledger reviews task-example` 和 `forge ledger readiness task-example` 回查评审历史、未修阻断和当前交付就绪结果。
非法参数、任务非 OPEN、目标无匹配或歧义、无有效失败记录时，命令向 stderr 输出诊断并非零退出，不追加恢复事件。纠正输入或目标后，在实际授权范围内重试。如果丢失成功回执，先查账本历史。成功恢复后在同一范围尚无新增有效阻断时，重复调用会被拒绝；再次恢复仍须操作者明确授权。

`review-record` 以实际评审区间统计体积，`readiness --json` 以实际交付区间统计。
区间提交数、端点差异文件数和增删行总和分别在 `advisories` 的 `commit_count`、`file_count`、`changed_lines` 中按 repo 返回。
文件数超过 80、增删超过 8,000 行、或只有一笔提交且增删超过 3,000 行，满足任一条件即建议按逻辑切片。Git 统计失败会略过该项。建议独立于评审登记和交付门禁。

## 豁免的适用条件与生命周期

豁免在账本中经历 `PENDING`、`APPROVED` 或 `REVOKED`，审批会重新核对申请绑定的条件。
主会话里由操作者单行发送 `批准 <id>` 或 `approve <id>`。申请和批准均保留事件，撤销使用 `forge ledger waiver revoke <id>`。
禁止使用 `request_user_input` 或 `request_user_input_async` 收集 Forge 审批短语。待审单号出现在多行消息或问答包装中时，Hook 会提示正确格式，单据保持待审。
可以用 `forge ledger waiver list --task "$TASK"` 查状态，再用 readiness 确认当前候选是否实际使用了豁免。

### `rw-` 接受当前评审风险

在同任务、repo、分支与冻结轮内，自最近一次有效通过报告以来累计至少两条有效的原生 `blocked`，
且新登记的一条是 L3 时，`review-record` 返回 `circuit_breaker.triggered: true`。
此时停止自动续修，向操作者说明真实触发条件、损失、恢复成本和继续修补的代价，由操作者选择续修或接受边界。

接受时用 `forge ledger waiver create` 的 `--review <seq>` 指向当前 HEAD 的原生 L3 阻断，并提供 `--task`、`--repo`、
`--reason` 和 `--revisit`。申请绑定任务、repo、分支、HEAD、冻结轮、评审序号、角色和原报告摘要。
获批后只解除该条阻断，适用的已审区间可计入该角色的覆盖。旧批准能否用于新判定取决于绑定的评审是否仍有效、角色门槛以及单据是否撤销。
操作者也可在申请时指定 `--disposition wont_fix` 处置当前有效的原生 L1、L2 或 L3 阻断，记录明确理由及重新审视条件。
若决定改变冻结承诺，走正式 amend 流程。

### `bw-` 处置验证阶段或配置要求的证据

发起基线豁免审批前，确认所有改动已提交，工作树干净。
审批拒绝时，先比较单据环境与当前配置。显式 isolated 验证仍可覆盖 worktree 配置。
阶段已移除时，诊断指出 repo 和 stage_id。策略变化时，对照完整的 `recorded` 与 `current` 摘要。
仅宿主机 PATH 或外部工具变化不影响策略。旧版摘要失配时，历史批准和回执仍可查询。重新验证，若同一阶段仍失败，按新摘要申请并批准新单，再核对定向测试和完整验证结果。

阶段豁免使用 `--stage <stage>` 与 `--sha <head>` 申请。创建需要当前冻结 HEAD 的完整验证确实执行了该配置阶段并失败，
且验证策略与环境可核对。可以附 `--baseline-log <path>` 留存日志摘要。正式日志和附件分别受该 repo 的[原始输入上限](verify-and-fixtures.md#失败解析与存量基线豁免)约束。配置了 `failure_parser` 时，验证记录和正式日志重放必须得出匹配的失败指纹。运行中止、启动失败或缺少可复现指纹不能作为这种阶段豁免的依据。

同轮完整验证若实际执行多个失败阶段，可用各自的 `--stage` 分别创建申请，共用同一 `failure_seq`。每笔批准仅覆盖绑定阶段。

获批后，在同一候选与冻结轮执行预期的 targeted test，核对预期用例实际运行，再重新运行配置的验证阶段并查询 readiness。
带指纹的批准可跨 HEAD 或冻结轮复用，前提是任务、repo、分支、阶段、策略与环境相同，
新执行得到的非空失败指纹集是已批准集合的子集，且本轮有有效的 targeted test 通过回执。
无指纹的阶段豁免只匹配申请时的 HEAD 与冻结轮。新失败、不可比较的指纹、策略变化或撤销都会使旧批准无法覆盖相应阶段。

配置要求的证据可用 `--evidence <configured-kind>` 和 `--sha <head>` 申请，范围同样固定到准确的 HEAD 与冻结轮。
例如某个已配置的环境验收项获批后，readiness 可将该证据项标为 `waived`，保留实际回执状态和豁免编号。
评审覆盖、验证的其他阶段和交付条件仍各自按对应证据判定。

## 代码路标

| 关注点 | 位置 |
| --- | --- |
| 角色派发、风险及接口文档判据 | `core/.agents/skills/review/SKILL.md` 及其 `references/`，`core/.codex/agents/review-controller.toml` 和 `reviewer*.toml` |
| 固定 Git 范围分诊和角色选择 | `src/git/range-changes.ts`、`src/ledger/review/review-plan.ts`、`src/ledger/review-facts/review-policy.ts` |
| 登记报告、校验冻结绑定和触发熔断 | `src/ledger/review/review-record.ts`、`src/ledger/review-facts/review-receipt.ts` |
| 祖先关系、区间拼接和未决项 | `src/ledger/review-facts/review-range.ts`、`src/ledger/review-evaluation/review-readiness.ts` |
| 风险豁免、基线豁免与主会话审批 | `src/ledger/review/risk-waivers.ts`、`src/ledger/review/baseline-waivers.ts`、`src/hooks/runbook-prompt.ts` |
| 交付前证据汇总 | `src/ledger/readiness/readiness.ts`、`src/ledger/readiness/readiness-gaps.ts` |

连续覆盖、角色触发、报告登记及指纹复用的行为可分别查阅 `tests/ledger/review-coverage.test.ts`、
`tests/ledger/review-policy.test.ts`、`tests/ledger/review-record.test.ts` 和 `tests/verify/failure-fingerprint-waiver.test.ts`。
