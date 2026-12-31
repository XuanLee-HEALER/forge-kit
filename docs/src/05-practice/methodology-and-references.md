# 方法论、外部借鉴与背景知识

Forge v0.13.33 把软件变更组织成有承诺、有输入、有执行记录、可以复核的任务。本章借助测试工程、构建系统、安全标准和 Agent 工程中的方法，解释这种组织方式的成本与成立条件。下文的类比是工程分析，外部项目的定义以各节引用的原始资料为准。源码地标均相对于 Forge 仓根。

## 一、Google Test Sizes 与反馈环

Google 的工程书第 11 章区分测试的 **size（执行资源和限制）** 与 **scope（所验证行为的范围）**。Small 测试被限制在单进程内，且不得阻塞或访问网络、磁盘；Medium 允许多个进程及本机 I/O，但网络通信限于单机；Large 则可跨机器。这些约束旨在压低不确定性与执行成本。同一段业务流程使用进程内替身验证，可以拥有较大的 scope 和较小的 size。参见 [Software Engineering at Google, Chapter 11: Testing Overview](https://abseil.io/resources/swe-book/html/ch11.html)。

反馈周期的经济性可以用一个简化模型说明。设每次编辑后的验证延迟为 L，缺陷被该次检查识别的概率为 p，每次尝试相互独立且 p 恒定，则首次观察到失败的期望验证时间为 L/p。此模型只用来分析重复尝试的成本，真实缺陷可能始终落在检查范围外（p = 0），并且失败之间可能强相关。即使将 L 降至很低，也无法补偿缺失的断言。频繁测试还要求失败能够定位到具体改动，否则排查成本将抵消快速反馈的获益。

对 Forge 而言，可以把反馈安排成三个层次：

| 入口或机制 | 主要收益 | 仍需验证的内容 |
| --- | --- | --- |
| `just check` | 类型、格式、结构等静态与工程约束快速检查 | 运行期协议、故障恢复、实际进程行为 |
| `just test-affected` 或定向文件测试 | 缩短改动到行为反馈的距离，提升定位效率 | 影响图外的契约及真实环境 |
| 任务级 `forge verify --mode all` | 用声明的阶段、配置、目标版本和证据约束交付 | 未纳入项目验收范围的行为仍需另行定义 |

实际测试入口见 `justfile`、`scripts/test-affected.ts` 和 `scripts/test-all.ts`。一个文件测试可能创建真实子进程，完整验证也可能包含轻量静态检查。Forge 这些反馈层次以及评审 Tier 0/1/2 都有自己的选择与证据规则，不能直接当成 Google 的三种 size。引入替身还要维护替身与真实边界之间的契约，关键 CLI、进程身份、文件系统和外部协议需要实际探针补证。参见[开发与测试](../04-operations/development-and-testing.md)。

## 二、Bazel、Buck2、Nix 与可复用结果的前提

一个构建可以抽象为函数 A(D, E) → O，其中 D 是声明的输入，E 是运行环境及未建模的状态，O 是输出。若对所有允许的环境 E₁、E₂，固定 D 时均有 A(D, E₁) = A(D, E₂)，才可以把环境从复用键里省略。将程序、参数、工具链、平台约束与依赖输入纳入明确的边界，是密闭执行（hermeticity）的基础。固定输入能够再现相同输出，还需要输出行为的确定性。时间戳、随机数、外部服务响应和宿主工具都可能破坏这个条件。

内容寻址以内容的摘要确定对象身份。构建缓存通常还需要一个由操作及输入决定的键 K = H(encode(A, D))，以及由结果描述映射到输出对象摘要的记录。成立的条件包括规范且无歧义的编码、足够完备的输入集合、可靠的摘要实现、可信的写入者及可校验的产物。密码学摘要的抗碰撞性支持工程上的同一性判断，但本身无法证明输入齐全、结果成功或执行者有权签发记录。

三种系统在不同层次体现这些思想。

| 外部机制 | 寻址及复用对象 | 成本与适用前提 |
| --- | --- | --- |
| Bazel | remote cache 分为 action 哈希到结果元数据的映射，以及输出文件的 CAS（内容寻址存储） | 必须描述 action 输入与输出，核对工具和环境的密闭性，并管理远端缓存的访问与可信写入 |
| Buck2 | action 以 artifact 为输入输出，action graph 表达依赖，action digest 用于远程执行和缓存查找 | 规则作者需要正确表达依赖，操作必须具备适当的密闭性和可缓存性，外部工具与动态依赖增加建模成本 |
| Nix | 输入寻址的 derivation output 由产生它的 derivation 决定；内容寻址的 output 由 store object 自身决定，固定输出须匹配预期摘要 | 环境与依赖须纳入构建模型，store path 的地址语义须区分输入和内容，固定输出的校验亦需可信的预期摘要 |

原始资料为 Bazel 的 [Hermeticity](https://bazel.build/basics/hermeticity)、[Remote Caching](https://bazel.build/remote/caching)，Buck2 的 [Glossary of Terms（Action、Action digest、Action graph）](https://buck2.build/docs/concepts/glossary/)，以及 Nix 2.34 的 [Input-addressing derivation outputs](https://nix.dev/manual/nix/2.34/store/derivation/outputs/input-address)、[Content-addressing derivation outputs](https://nix.dev/manual/nix/2.34/store/derivation/outputs/content-address)。例如 Nix 的固定输出可容纳获取外部内容这一操作，但对结果施加预期摘要约束，因此构建过程本身与产物身份是两个不同的问题。

Forge 借相似的输入见证思想回答另一个问题：能否采信先前的验证回执？验证结果是一项带来源的事实，既包括证明针对的版本和计划，又包括执行输入与原始结果。阶段的因果输入变化或策略变化可能使原记录失去适用性。相同 SHA 也不足以单独判定可复用，因为工作台配置和历史夹具可能变化。

| Forge 证据要素 | 它约束的问题 |
| --- | --- |
| 目标 SHA、范围和阶段选择、`policy_sha256` | 记录是否适用于目标候选与当前计划 |
| action inputs、准备动作、依赖阶段、夹具摘要与执行输入见证 | 上次观测是否仍对应本次阶段实际需要的因果输入 |
| 原始实跑成功及日志、事件来源 | 是否存在真正执行得到的成功事实 |
| 复用前路径、策略、输入、检出和夹具复核 | 从选取旧记录到正式采信过程中是否漂移 |

源码见 `src/verify/receipts/verification-receipt-reuse.ts`，其中 `verificationReuseKey` 调用组合策略、候选、夹具和执行键；复用路径还在事务内核对来源及当前输入。`src/verification-runtime/execution/verification-launch.ts` 则负责执行输入的文件见证。阶段级继承、全任务见证与缩减记录有各自的就绪条件，详见[验证与夹具](../02-engine/verify-and-fixtures.md)。

这一机制管理的是本地验证的证据适用性。Forge 的项目 action 可以调用已有工具，也可能读取未声明的环境或依赖，因此没有自动获得通用远程缓存、可复现构建或全环境密闭的保证。项目若引入上述构建系统，也仍需判断其测试通过证据的适用范围。遗漏关键输入时，无法靠提高摘要位数来补救。

## 三、测试影响分析与 cargo-nextest

测试影响分析（Test Impact Analysis，TIA）解决在变更后应选择哪些测试的问题。Microsoft Azure Pipelines 的 TIA 文档描述了根据已建立的测试与文件依赖映射选择测试，在未知文件类型时回退全套并建议定期全跑；也建议将选择结果与全套实跑结果对照验证。参见 [Use Test Impact Analysis](https://learn.microsoft.com/en-us/azure/devops/pipelines/test/test-impact-analysis?view=azure-devops)。

可以把程序依赖建模成有向图，边 u → v 表示 u 依赖 v。设变更集合为 Δ，测试文件集合为 T，则基于图的影响集合是所有能沿依赖边到达 Δ 的测试，即 T 与 Δ 的逆向可达闭包的交集。如果真实受影响测试集合为 I，安全的选择 S 需要 I ⊆ S。建图必须覆盖实际因果依赖，包括配置文件、运行时发现的模块、子进程启动的脚本和数据文件。图对这些关系的近似会导致漏选或误选。误选增加执行成本，漏选可能改变验收结论。静态可达性也无法证明一个被触及的行为必然失败。

Forge 仓内的 `selectAffectedTests`（`scripts/test-affected.ts`）先检查全套触发条件，再合并直接修改的测试、域映射和文档等显式映射，最后通过静态 import 的反向遍历补充间接依赖。分析失败回退全套。域映射定义见 `scripts/test-affected-domains.ts`。这种混合方案允许把静态 import 看不到的 Python 夹具等关系纳入选择；映射维护与全验收仍然必要。影响选择得到的是文件清单，任务级验证还要按配置检查实际执行或合法继承的证据。

cargo-nextest 关注另一条轴：已经选中的 Rust 测试如何运行。其默认模型让每个测试独占一个进程，利用操作系统的进程生命周期控制启动、退出、超时、取消和重试，降低进程内全局状态相互干扰的风险。相应代价是进程创建成本，以及原本共享的内存缓存或服务需要重新设计。不同进程仍可能共享磁盘、端口和外部服务。参见 [Why process-per-test?](https://nexte.st/docs/design/why-process-per-test/)。

对于 N 个互相独立的作业，时间为 t₁ … tₙ，且同时运行的工作槽为 m，即使没有调度开销，完结时间也至少为 max(max(tᵢ), Σtᵢ/m)。实际存在串行尾段、资源争用和进程开销，故简单提高 m 不一定缩短完成时间。

Forge 的 `scripts/test-suite-plan.ts` 按文件组织并行与串行作业，并按稳定规划分片；`scripts/test-suite-scheduling.ts` 按负载调节默认并发，等待并行阶段结束再进入串行阶段。`scripts/test-all.ts` 的有界失败文件复核按完整文件重跑。这里的执行粒度通常是测试文件，特定长文件又有内部切分，与 nextest 默认的每测试进程隔离不同。选择、调度、重跑与阶段级证据采信分别处理不同问题，不能把任一层的通过推广为所有层的充分证据。

## 四、内外环与左移

开发内环是频繁编辑、检查和调试的循环，外环涵盖协作、集成、发布及部署环境中的检查。左移（shift left）把可以更早发现的问题移到开发流程前端，使修改者还能借助新鲜的上下文进行定位。参见 Microsoft 的 [Azure test guide for JavaScript applications](https://learn.microsoft.com/en-gb/azure/developer/javascript/core/test-azure-sdk-integrated-code) 与 [Shift testing left with unit tests](https://learn.microsoft.com/en-us/devops/develop/shift-left-make-testing-fast-reliable)。

一种投入判断是：若新增前置检查成本为 c，它以概率 q 发现某类问题，避免下游平均额外返工成本 d，则 qd > c 才能在该简化期望模型下节约投入。这里忽略误报、维护和关联故障，实际取舍还应考虑错误影响的不可逆性及独立验收的强制门槛。仅依赖轻量模拟检查可能让环境差异和集成故障一直留到外环。

Forge 对应策略包括：

- 在需求前端确认可观察承诺，以独立规格和锁定断言为后续验收建立依据。
- 将输入与夹具可用性检查放到昂贵准备与阶段运行之前，`src/verify/execution/verification-preflight.ts` 的 `preflightVerification` 对固定提交中的声明输入和必需夹具作预检，`src/workbench-ops/doctor-verification.ts` 的 `inspectVerificationInputs` 用于诊断声明输入。
- 在迭代中选择受影响的阶段或文件，任务级仍按有效计划及当前候选复核执行证据；评审针对稳定提交，交付前按实例策略完成独立防护与终点审批。

因此项目缺少声明脚本时，可以在启动昂贵测试前得到错误位置，但预检通过仅代表其所检查的输入条件。真实 CLI、部署环境与任务级证据的检查仍由相应阶段承担。Forge 组织本地审验与交付流程，线上监控和部署后的外部反馈需要由项目配置自己的适用终点与观测机制。参见[评审模型](../02-engine/review-model.md)与[交付与 Ship](../02-engine/delivery-and-ship.md)。

## 五、OWASP ASVS 5.0 与 Agentic Top 10

OWASP Application Security Verification Standard（ASVS）5.0.0 是面向 Web 应用与服务的技术安全验证要求，帮助开发、测试和采购双方明确须验证的控制。它于 2025 年 5 月发布。对于 Agent 系统，OWASP Gen AI Security Project 的 2026 Agentic Top 10 则提供风险分类、描述及缓解指导，例如目标偏离、工具滥用、权限滥用、记忆污染、级联失效及人机信任风险。参见 [OWASP ASVS](https://asvs.owasp.org/) 和 [OWASP Top 10 For Agentic Applications 2026](https://genai.owasp.org/top-10-for-agentic-applications-2026/)。

一个安全要求能否被验证，取决于清晰的信任边界、可观察的控制措施及针对该控制的检验。Agent 的自然语言处理具有不确定性，将权限与批准状态交给外部确定性控制，可以缩小错误决策的直接影响，但会引入规则维护、人工审批等待和误拒绝的成本。

| 风险视角 | Forge 对应的控制点 | 证据与边界 |
| --- | --- | --- |
| 输入、状态与操作的技术控制（ASVS） | 配置入口校验，文件路径及身份见证，Guard 命令判定 | 应检查真实入口、符号链接与检查后替换等情形 |
| 目标、工具及权限风险（ASI01–03） | 操作者确认承诺、钩子与 Guard 判定、Rex 的身份绑定和审批见证 | 自然语言中的授权说法不能代替已绑定的操作许可 |
| 记忆和多步工作流风险（ASI06、ASI08） | 固定规格、账本事件、前置条件和就绪核对 | 仍需检查资料来源、任务归属和证据摘要，避免错误沿后续任务传播 |
| 人机信任、交付风险（ASI09） | 区分自动拒绝与真实审批等待，按实例启用独立防护核对 | 审批须关联实际目标、内容和当前会话，展示只是证据的一部分 |

对应源码包括 `src/guard/evaluate.ts` 的 PreToolUse 判定、`src/rex/process-identity.ts` 和 `src/rex/prompt-binding.ts` 的身份与提示绑定，以及 `src/workbench/instance-security.ts` 的独立防护配置解析。模式适用时，交付前防护评审检查声明边界与实现证据；它与常规业务、质量评审分别承担职责。详见[Guard 与钩子](../02-engine/guard-and-hooks.md)及[评审模型](../02-engine/review-model.md)。

本项目面向单用户本地工作台和回环界面，工具授权还受运行平台约束。这些对应关系只说明相关设计意图和可检查的控制点，不构成 ASVS 合规等级、OWASP 认证或 Agentic Top 10 全覆盖的结论，也不承诺抵御已失陷主机。

## 六、长程 Agent 工作的上下文隔离与外置状态

OpenAI 的技术文章 [Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/) 描述了工具与模型之间的迭代，以及通过 compaction 管理有限上下文窗口的机制。压缩保留用于继续工作的代表性信息，但任务涉及的版本、审批和验证事实仍需可复核的外部记录。

长程任务的难处之一在于不同工作阶段的误差可能相关。假设两个审验者各自漏掉同一个缺陷的概率为 p₁、p₂，只有在漏检事件独立的前提下，二者同时漏检的概率才为 p₁p₂。如果两人照抄同一推理、使用同一错误测试预期或者取得同一份失真的摘要，错误就可能强相关；增加审验人数的收益也可能很低。

Forge 的完整流程采取职责分离：操作者先确认 SSOT（单一事实来源中的需求承诺），独立技术规格作者和测试规格作者据此派生规格，评审后冻结。受管规则 `core/AGENTS.md` 要求相关角色首次及重新委派采用 `fork_turns="none"`，让任务书中的材料、目标、授权范围明确传递，减少直接继承上游对话所带来的迎合。独立上下文并不意味着统计上的完全独立，也不能消除共同资料错误、共享模型偏差或幻觉。交接材料不充分还可能造成重读、重复调查及条件遗漏。

外置状态进一步把易丢失的内容分成可复核的实体：

- SQLite 账本记录任务状态与事件，`src/ledger/base/transactions.ts` 的 `withImmediateTx` 约束事务提交与回滚，`src/ledger/base/schema.ts` 声明事件表及阻止更新既有事件的触发器。
- 规格、确认及冻结的规则位于 `src/ledger/spec/spec-confirmation.ts`、`src/ledger/spec/spec.ts`。审批事实通过账本入口记录，下一轮实现应以冻结的承诺为输入。
- `src/ledger/memory/memory.ts` 的 `taskMemory` 和 `renderMemory` 提供任务记忆投影，`src/ledger/relay/relay-card.ts` 提供接力卡片发布机制。记忆和接力帮助新会话获取进展和待解决事项，涉及候选 SHA、计划、批准或原始结果时仍需回到权威记录核验。

这些机制将关键决策与证据留在工作台，可独立于单个上下文窗口复核。维护它们需要额外的任务书、摘要、事务及持久化生命周期管理。参见[规格与冻结](../02-engine/spec-and-freeze.md)、[账本与证据](../02-engine/ledger-and-evidence.md)及[父子任务与记忆](../02-engine/parent-child-and-memory.md)。

## 七、方法对照与反馈闭环

| 方法 | 信任前提 | Forge 实践 | 差异与代价 |
| --- | --- | --- | --- |
| Test Sizes | 资源约束被执行且替身契约有效 | 快速检查、文件测试、任务级验证 | 反馈分层没有自动实施 Google 的 size 限制，关键边界仍需真实探针 |
| 密闭构建、寻址 | 输入充分、结果可重复且可信 | 策略、阶段输入、文件见证与回执复核 | 选择性采信证据，需维护影响范围、输入声明和原始执行记录 |
| TIA 与 nextest | 依赖图完备、作业隔离和调度适当 | 静态影响图、显式映射、文件级调度和分片 | 静态覆盖有限，使用全套回退及独立验收，误选与进程开销须权衡 |
| 内外环与左移 | 快检能检查目标条件，后续门槛有效 | 缺输入预检、迭代验证、固定版本审验 | 前置成本和后期集成成本并存 |
| OWASP 安全方法 | 威胁模型、可验证控制、可信授权 | 本地 Guard、身份绑定、审批和独立防护 | 部署边界不同，风险分类不等于通过标准全部要求 |
| 上下文隔离与外置状态 | 交接充分、来源可信且任务归属明确 | 独立派生与审验、账本事务、任务记忆 | 额外的信息传递成本及共同错误风险 |

下图展示这些方法如何在 Forge 的完整流程中配合。外置账本记录确认、冻结及执行证据，为下一轮提供可核查的上下文。规格或候选发生变化时，需要按相应规则重新确认、审验或补齐证据。

```mermaid
flowchart TD
    A["操作者确认承诺 SSOT"] --> B["独立技术规格"]
    A --> C["独立测试规格"]
    B --> D["独立规格评审与冻结"]
    C --> D
    D --> E["实现与输入预检"]
    E --> F["快速检查与受影响测试实跑"]
    F --> G{"候选可提交审验？"}
    G -->|否| E
    G -->|是| H["固定版本独立评审与任务级验证"]
    H --> I{"就绪证据与交付门槛满足？"}
    I -->|否| E
    I -->|是| J["批准的交付终点"]
    A --> L[("SQLite 账本及规格")]
    D --> L
    H --> L
    J --> L
    L --> M["任务记忆与接力"]
    M --> E
    M --> A
```

各方法共同要求读者能回答三个具体问题：当前承诺是什么，证据针对哪组输入和哪个候选，剩余风险由哪个控制点承担。缺失这些前提时，应沿[实战踩坑、演化复盘与架构取舍](field-lessons.md)中的场景检查实际机制。
