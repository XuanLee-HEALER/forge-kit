---
name: feature
description: 开发正式需求或架构变更时，从规格分档、独立实现与测试推进到验证和授权交付。
---

# 实施需求

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

评审会话以最近一次有效 `PHASE_CHECKPOINTED` 为窗口边界，同阶段 R1→R2 优先续接负责未闭环 blocker 或受影响范围的原会话，跨签收边界按阶段签收参考退役旧会话并隔离重新派发。媒体等大载荷分批抽检遵循 review 的新会话特例。

双层工程规则可通过 `extensions.engineering` 配置。implementer 实施前、reviewer-quality 评审时在任务书指定工作台根运行 `forge instance show engineering <repo> --json`（默认范围用 `default`，名为 `default` 的仓用 `./default`；list 同名项首条为全局、后续为仓）。仅无命令环境读[受管默认工程规范](references/default-engineering-standards.md)，查询失败须报告并等待更正。全部工程不变量必须满足，违反时按风险标尺结合信任边界与实际损失定级，可判 Must-Fix。启用的实现偏好用于初版设计，可因语言惯例或上下文直接偏离，无需 decide 或 amend；仅偏好偏离最多给非阻断建议或 Cheap-Fix，不登记 blocked、不触发熔断。关闭的偏好不作评审依据。冻结规格与工程不变量优先于偏好，既有 Tech Stack Check、avoid 及偏离审批契约不变。

涉及鉴权、测试或验收辅助、环境边界时，先查实际代码控制点，再据证据判断风险。禁止未读代码直接拒绝；严格遵守操作者明确的安全与交付边界，禁止擅加白名单等未请求限制。

**输入**为需求、目标仓及分支、授权终点和实例工作说明。先用 `forge ledger status` 恢复既有任务，或用 `forge ledger open` 登记 repo、branch、endpoint 和 depth。endpoint 取操作者授权的最终交付目标，缺省取实例终点。阶段性停在中间环境验证时沿用该终点。一项正式任务沿用同一账本。

多步常规 Git/PR 操作、lint 和格式修复循环、收尾清理以及实例声明的确定性运维或通知 SOP 打包派给 `executor`，首次派发显式使用 `fork_turns="none"`。广度只读检索和日志整理交给 `scanner`，实现与测试分别交给独立的 `implementer`，同模块或同轮关联小改动优先合为中等粒度工作，单条轻量命令和主会话审批及绑定执行由主控负责。

并行批次优先整批等候并统一汇总，阻塞需裁决或异常止损及时处理。主控对已知长任务按量级给 `wait_agent` 单次充足上限（如 600–1200 秒），由原生消息事件提前唤醒，避免 60–120 秒短轮询。新决策或评审打回使验收或压测作废时，停止旧轮。旧证据禁用于新候选，新提交后重新核对评审范围。

在索取 `确认规格 <task-id>` 或 `confirm spec <task-id>` 前，先在实际工作台根运行 `forge doctor --json`，检查 `hooks_trust`。若 `checked: true` 且 `trustedCount < totalCount`，先停在确认门槛并说明恢复步骤：若在已打开的 Codex 会话内刚初始化，当前会话无法发现新建的 `.codex/hooks.json`，须退出并运行 `codex resume -C <dir> <session_id>`，或在实际工作台目录新开会话，再通过 `/hooks` 或 Codex Desktop Settings → Hooks 审查并信任。待信任后复查 doctor JSON，再索取确认。未检查或诊断失败不能宣称已授信，诊断结果不能替代人工单行见证及账本确认。

完整模式写完 `ssot.md` 并清零 `OPEN:` 后暂停，展示承诺摘要与文件路径，请操作者在主会话聊天框单独发送一行 `确认规格 <task-id>` 或 `confirm spec <task-id>`。启动完整流程或填写 `CONFIRMED:` 均不代表确认。新任务在账本记录 `SPEC_CONFIRMED` 前禁止派发技术规格和测试规格作者。首次冻结前改动 SSOT 须重新展示并确认。

Forge 审批短语仅由操作者在有权主会话单独发送一行，或由 Rex 的 Forge: Approve Pending… 面板经操作者明确确认后提交该单行；均须核对既有 UserPromptSubmit 人工见证与账本结果。禁用 `forge ask`、`request_user_input` 或 `request_user_input_async` 收集这些短语。

Rex 接力中仅供自动化的会话登记不能用于面板审批，由操作者在有权主会话人工输入单行。严格直连重新登记，或同工作台正常 resume 后独立复验与旧登记不同的 daemon 模式前台 Codex 进程身份，可恢复原面板资格；缺证仍使用人工单行。

普通问题和裁决在 Rex 且 `forge rex status --json` 显示 `ask_attemptable: true` 时优先使用同步 `forge ask --json`（参数见 `forge ask --help`），只采用 `answered` 的完整答案。`ask_available: true` 表示客户端能力已证实，Guard 才会强制分流。非 Rex 或原生能力不可用时优先用 `request_user_input` 或 `request_user_input_async`，或单独简短提问并立即结束本轮。取消或超时须尊重操作者意图，禁止代选。禁止把待决问题埋在进度长文里，或用 `send_message_to_user_async` 提问后继续执行。

冻结后的实施与修复阶段，主控只编排账本与规格、派发独立评审和验证、简报进展。业务及生产代码、数据库迁移、契约测试一律交给 `implementer` 修改，主控禁止直接改动。

`forge ledger amend` 不另设人工审批门槛。每次 `--reason` 须如实写明操作者对本次具体变更的明确批准，或说明属于无人值守的测试夹具或接线修复，并保留原业务断言和阈值。禁止虚构或沿用旧批准。交付报告逐项列出所有修订及理由。

完整模式的 `ssot.md` 只承载初始核心不变量与稳定业务契约，夹具、验收登录和环境接线写入 `test-spec.md`。首冻仅有三份规格。首冻后兼容新增承诺通过 `forge ledger amend --scope addendum` 首次创建或追加 `addendum.md`，另起 Markdown 条目写明承诺和适用边界。只解锁增补及两份派生规格，保留 SSOT 哈希、旧增补条目和已锁测试。独立评审增补、派生规格和新增代码时，对照 SSOT 和前序条目核查语义一致性；哈希一致不能代替语义审查。冲突列为 blocked，经操作者裁决后用 `requirement` 或 `invariant` 修订 SSOT；完整模式须在末次相关修订后重新人工确认 SSOT 再重冻，迁移目录先用 amend 的 `--spec-dir <dir>` 声明。

重冻按角色水位保留有效评审覆盖。requirement/invariant 推进全部角色，tech_spec 只推进 quality/simplify，addendum/test_spec 不推进。按 review-plan 的 dispatch_ranges 分派实际可登记范围，并核对 pending_ranges 覆盖缺口和 blockers；评审覆盖复用不豁免验证。子任务只开发、评审和验证从初始分叉点 P0 到 C_end 的自身差异，独立关账，不引入 P0 后父分支更新、不合回父分支；父任务独占集成、冲突解决、语义适配、合并边复核、集成验证及 absorb。

Thin Orchestrator：预计超过约 40 行的日志、diff、检索或排查交给 scanner、analyst 或 executor，只收最多 15 行结构化摘要与产物路径。压缩后按需读短段落。大矩阵、日志表格逐行核对及符号映射先用确定性脚本或 scanner 筛出缺口和争议，只将少数因果或语义问题交 analyst，禁止多路深度模型直接扫大表。

严格契约的长程任务先按独立阶段安排检查点，明示停机条件，避免无停机条件地持续自治。

阶段签收可选，需要时可在同一 OPEN 任务显式启用 Phase Checkpoint，执行 [阶段签收与转向](references/phase-checkpoint.md)。FAT 联调、PR 更新暂停点或下轮 amend 前，若候选全角色通过且阶段及验证见证满足条件，建议用 `forge ledger phase checkpoint` 签收。多仓仅微调单仓时用 `forge ledger amend <task-id> --repo <repo>`（可重复），按受影响仓及角色重审合法签收末端后的范围。活动阶段用 `forge verify --stage <id>` 定向验证；最终交付仍须任务级全量验证，使用 `forge verify --mode all` 并省略 `--stage`。

独立阶段完成或主会话累计多次压缩（例如至少三次）时，在旧主会话登记接力。

```sh
forge ledger relay <task-id> --summary "<进度摘要>" --next "<精确下一步>" \
  --completed "<已完成切片>" --remaining "<剩余切片>" --risk "<风险>"
```

可重复传入 `--completed`、`--remaining` 和 `--risk`，也可省略。Rex 中可选 `--spawn`，或登记后运行 `forge rex relay <task-id>`，支持 `--layout split|tab`、`--focus`、`--json`。账本先提交，任务保持 OPEN；新会话只带入 `$ready <task-id>`，保留旧会话。核对 `spawn` 回执，重复或结果不确定时先查可能已创建的窗格，明确未创建时可重试或手工新开主会话执行 `$ready <task-id>`。自动接力不传递人工审批指令；发版移交继续用 `handoff`。

1. **定档和确认。** 默认完整模式。只有改动局部单纯、未触及核心不变量或关键契约、主干已有覆盖三者均满足才用轻量模式。用 grill 收敛需求。
2. **冻结。** 完整模式先由操作者确认 SSOT 并授权开工，核实账本已有人工 `SPEC_CONFIRMED`。Live Contract First：涉及外部 CLI、Daemon、OS、数据库或外部 API 协议时，Root 在派生技术规格前组织已有授权内的最小只读真机探测，记录目标、版本/环境、真实参数、输出或载荷结构、退出/响应状态及脱敏证据位置。禁止写业务状态、读取秘密或扩大权限。用命名角色 `implementer` 将同一 SSOT、生效实例规则和共同脱敏探测事实分别交给两个无共享历史的作者，一位产出 tech-spec.md，另一位产出 test-spec.md，各有独立任务书、仅写自己的文件，互不读取对方产物。技术规格据实确定协议、输入输出与错误边界，测试规格明确真实入口的非交互真机门禁、断言与证据。独立命名角色 `reviewer` 新上下文同读三份规格、共同事实、实际入口，按工作台根 `.agents/skills/review/references/spec-review-framework.md` 与 risk-rubric.md 执行五维评审。无法探测或实测时明示缺口、原因和待核实契约，关键缺证按 incomplete 处置，Mock 或编译结果不得充作真机通过证明。首次派发每位 `implementer` 和 `reviewer` 时均显式使用 `fork_turns="none"`。按框架四类分流，主控仅向各作者回传归属其文件的必要摘要，保持互盲；修订后独立复核三份规格。SSOT 歧义由操作者裁决，首冻前修改后重新展示确认。阻断、歧义和关键缺证清零，两份派生规格评审通过、SSOT 承诺及风险边界一致时，自动冻结三份文件并进入双轨实施。轻量模式以用户确认的 `scope.md` 冻结。变更其中的交付范围须经用户确认，以 `requirement` 或 `invariant` 范围 amend。仅修订测试或技术方案时保留已冻结的范围承诺。使用 `forge ledger freeze <task-id>`。
   技术规格作者说明职责落点、数据流、共用判断及存储所有权，依真实入口与现有代码回答设计三问：
   - 回答同一业务或状态判定的入口是否共用准备与权威推导主干？
   - 新增逻辑是否沿职责和边界拆出独立协作者，避免巨型闭包或中心函数继续累积状态分支？
   - 是否遵守领域存储和依赖所有权，避免绕过公开领域接口直接查询数据库或访问内部状态？

   不适用的场景说明理由，按既有风险标尺判断阻断，证据缺失单列。

   用 `forge instance show tech_stack <repo> --json` 查每个挂载仓。已配置规则时，在完整模式的 `tech-spec.md` 或轻量模式的 `scope.md` 写入 `## Tech Stack Check`，按 `<repo>/<id>` 逐条标注 `USE`、`N/A` 或 `DEVIATE` 并说明理由。
   优先采用 `prefer`。确实无法满足需求时，先向操作者说明原因及替代方案，获同意后用 `forge ledger decide <task-id> --key stack:<repo>:<id> --summary "..."` 落账，再冻结。
   实现中途需要偏离时，同样先取得同意并执行 `decide`，再执行 `amend --scope tech_spec`、更新选型核对并重冻。轻量模式只改 `scope.md` 的核对章节，保留章节外原文。
   完整模式在 `ssot.md`、轻量模式在 `scope.md` 写唯一的二级章节 `## Assumptions & Missing Inputs` 或 `## 假设与缺失输入`。无未确认假设可写 `- NONE`；已确认边界逐条写 `- CONFIRMED: ...`；缺失输入写 `- OPEN: ...`。存在 OPEN 时先向操作者取证，将结论写入正式正文或转为 CONFIRMED，清零后请操作者确认规格，再按所选模式完成冻结。

   规格确认前按 review 的两阶段防护门控检查各目标仓生效 `forge instance show security <repo> --json` 与 SSOT 实质 `## Security Boundary` 声明。仅 pre_delivery 或实质声明启用，空标题、说明和示例不计声明，none/未配置且无实质声明直接跳过，不增加专项阅读、清单、派发或证据要求。启用但目标不明确时按 grill 对齐：依据已有 HTTP、RPC、鉴权、数据库、文件、CLI、LLM 工具入口，以 2–4 道白话选择题确认暴露、权限、资产、输入、多租户/Agent 及各仓排除前提，代拟实例配置或 SSOT 声明。具体变更须操作者授权，遵守既有 SSOT 确认规则，不擅改实例。

   启用时两个规格作者共同读取工作台根的 `.agents/skills/review/references/security-rubric.md`，技术作者依据已确认威胁、资产、边界及排除项声明适用基础安全不变量和实际控制点位置，测试作者独立写关键边界反例及证据要求。规格 reviewer 按同一标尺串联威胁、控制点和反例，依五维框架分流。规格阶段不派发 reviewer-security；轻量模式在 scope.md 核对适用范围与验证设计。

   计划内分阶段先确认架构，使用 Phase Checkpoint 签收；非预期整体重写用 `forge ledger abandon <task-id> --reason ...` 留痕终止旧任务并另开新任务，禁止手改评审基线 SHA。

3. **双轨实施。** 规格冻结后用命名角色 `implementer` 同时派发两个独立上下文，分别负责实现和用例，并约定文件归属，同模块或同轮关联小改动合为中等粒度工作，仍保持实现、测试独立。首次派发每位 `implementer` 时均显式使用 `fork_turns="none"`。完整模式给实现作者 SSOT 与技术规格，给测试作者同一 SSOT 与测试规格。轻量模式给两位作者同一份 scope。两位作者各自依据冻结输入开工，均可在另一方尚未产出文件时推进。选 B 隔离特例时，核对规格和 `forge ledger decide` 均已记录适用范围、下线条件与重议触发。实现限定于外围模块及单一接线，核心实体、表、签名零侵入，避免特殊开关和单例抽象，允许少量边缘重复。确认移除模块与接线后核心测试可原样通过。再次叠加同类特例或达到下线条件时请操作者重议。夹具需能清理，契约用例落盘后用 freeze 的 `--lock-tests` 绑定路径。改动冻结承诺须经操作者裁决后 amend 并重验受影响下游。
   Slice Commit：实现和测试作者各自按单主题切片，可编译、自测通过即提交。返工按问题域分组，禁止整任务攒一笔。
   每个 `implementer` 限单阶段或单轮修复。跨阶段、跨天或复修超过 1 轮时，须以 `fork_turns="none"` 新开干净的 `implementer` 会话，禁止用 `followup_task` 长期续用同一会话。
4. **独立审查及验证。** 使用 review。每次派发原生评审角色前先看最新 `forge ledger reviews <task-id>` 与 `forge ledger review-plan <task-id>`，按计划 tier、实际覆盖缺口、修复差异及 blocker 来源选择本轮角色；同阶段小修只续接对应问题分片、提出问题的全局角色以及实际受影响分片，保留必需覆盖、水位、阻断和熔断。处理意见时从工作台根读取 `.agents/skills/review/references/risk-rubric.md`。除强制门槛，因果输入改变或缺有效通过证据时审验受影响部分。Tier 0 仅文档/配置按真实影响；Tier 1 产品代码零差异且仅改测试/夹具/验证辅助，轻量质量审防断言弱化，跑受影响部分并继承有证产品阶段；Tier 2 产品代码变化，审验受影响契约。按职责拆分验证阶段的 `when_globs`/`exclude_globs`，用 `depends_on` 声明传递依赖，声明准备动作的 `inputs`、每候选必跑阶段的 `always: true` 及必需夹具 `required_fixture_env`。选中输入与必需夹具在检出和准备前预检，实际检出检查 `forbidden_paths`；复用、命名及缩减均不免检查。新候选仅在影响范围、配置、执行输入和夹具均有证据时继承原始实跑通过阶段；回执核对原始提交和序号，证明不足时实跑。独立评审收敛、至少主要阻断清零且候选 SHA 稳定后，才启动重型完整 `forge verify`。最终稳定候选按 verify 指引一次完成任务级 `forge verify --mode all`（省略 `--stage`），禁止在其外对同一 SHA 重复全量单测；同版本同条件同计划的成功回执可供其他线程复用。按 verify 补齐 `required_profiles` 各任务级全量；缩减独立留痕，仅可信原始实跑及有效因果证明可计入就绪。主会话（Root）用 `forge ledger readiness <task-id> --json` 查询 `verification_hints`，结合项目实际情况决定验证档位、具体命令、环境和夹具。默认 `worktree` 复用本地依赖，`isolated` 先运行项目声明的准备动作，`--offline` 给这些动作传递离线意图。耗时完整验证由 executor 按已指定步骤运行，首次派发显式使用 `fork_turns="none"`，执行结束后一次返回正式回执和关键结果。失败按实际阶段、退出状态和脱敏日志交给主会话。安装依赖、切换环境、变更档位、改配置或放宽检查由主会话裁决。

预计十分钟以上的压测、全量端到端等长任务在后台运行，stdout 和 stderr 重定向到任务运行目录的日志。执行者等待命令结束后核对实际退出码，按完成、阻塞需裁决或异常止损一次回报。

按 review 的两阶段防护门控，仅启用时在常规评审及验证收敛后、交付前对稳定候选独立核对一次，开发循环不得派发 `reviewer-security`，不增加 business、quality、simplify、comments 专项职责。任务书绑定最终 base/head、完整模式冻结 ssot.md、tech-spec.md、test-spec.md 或轻量冻结 scope.md 与生效实例安全边界，以及已有验证证据。Root 保存候选绑定原稿，展示 SEC-01 起编号清单（无事项明确记），等待操作者一次回复选择各项修复、忽略或延期，逐项 `forge ledger decide <task-id> --key security:<编号> --summary "<选择、理由、报告指向>"` 记录裁决。修复后须重新取得有效常规评审及验证证据；独立核对不重派，不登记常规 blocked、不参与熔断或逐项 rw-，不能替代常规评审或解阻。缺裁决或有效证据停在交付门。

5. **交付。** 使用 ship 到达实例及用户指定的终点。默认取得 PR 合入 main 的远端回执。外部 PR 意见按 pr-triage 裁决并验证新版本。

## 外部与端到端验证脚手架

编写外部或端到端脚本前先查 `forge instance show harnesses <repo> --json`。编写远端或浏览器脚本前先做最小真机探针，核实实际路由、DOM、API。自研验证流程强制拆为 setup（建夹具和 lease 清单）、stage（分段执行、独立回执）、teardown（统一回收并核验）；各环节可复用共享底座。禁止失败即全销毁的单体脚本。区分业务断言失败与脚手架自身异常，后者（含超时、选择器和约束错误）连续三次立即停机诊断。

单文件且复用底座的薄脚本，≤200 行及 201–300 行均免预审。其他自研脚手架（包括 >300 行或多文件新框架）运行真实远端前必须通过一轮单角色轻量架构评审，核对底座复用、三段解耦、`forge git drift` 容忍、幂等清理、脱敏及上移为实例底座的必要性。免预审仍须探针和熔断。

## 测试规格的双向核对

测试规格作者、独立 reviewer 和主线程按工作台根的 `.agents/skills/review/references/risk-rubric.md` 确定必测范围。派发规格作者与评审角色时提供工作台根，测试规格任务书另附以下判据。轻量规格中的补充用例按同样的判据核对受影响的承诺。

- 逐条 `INV-*` 核对至少一个正例和一个关键反例。覆盖公开主路径、L1 失败与恢复、适用红线和已承诺的兼容基线。
- 对状态机、账本、权限、计费等有状态核心及预演/实跑、增量/全量等双模式能力，按适用性优先使用差分对拍或不变量/状态序列属性测试。说明方法、共同输入与状态、可比较投影或不变量、状态迁移与失败恢复、关键组合边界及可观察结果。差分允许已承诺的模式特有副作用或输出投影差异，属性测试采用可重复序列和断言；无可信比较基线或不适用时说明理由并保留可判定契约用例。
- 逐用例指出所依据的承诺，核对断言是否能区分正确与错误行为。一个用例可覆盖多项承诺。剪除罕见条件的笛卡尔积、与公开入口重复的内部用例、未承诺的历史混跑和框架自带行为。技能与角色指引可用实际任务书、评审报告或对照场景核验。

登记 blocked 评审时按 review 标尺填写 `--risk L1|L2|L3` 和 `--open-issues Q-1,Q-2`，列全本角色当前未闭合的稳定 ID，闭合后移除，同一问题跨轮不改 ID。回执出现 `circuit_breaker.triggered` 时立即停止自动修补。`reason=convergence_stalled` 时请操作者审视上游抽象或范围边界。触发独立 L3 熔断时仍按 review 说明风险和修复代价。仅在操作者针对本轮明确批准继续后，才可按获准的任务、仓、分支和角色执行 `forge ledger review-resume <task-id> --reason <原因>`（目标参数见 `--help`），原因须如实记录本轮授权。禁止代理自行放行。恢复只重置匹配的熔断计数，未解决的评审阻断仍按原规则处理。操作者可通过 `rw-` 流程人工接受 L1/L2/L3 的不修复处置或原 L3 风险豁免；审批提示保留原等级和影响，批准前不解阻。

**输出与完成条件**为冻结规格、绑定实际 SHA 的评审和验证证据、交付回执及账本状态。正式移交时报告接收方和见证，外部条件未满足时说明实际停在哪一步。

## 运行产物与收尾

新增回归文件可在完整测试锁快照之外继续编辑，提交后用完整的 `freeze --lock-tests` 列表纳锁。已锁文件须先获准修订。

收集验收报告、日志和回执并保存到任务运行目录顶层，及时清理临时克隆和重型压测目录。关账后用 `forge ledger prune --heavy-runs --task <task-id>` 预览本任务候选，核对保留项与删除范围后用 `forge ledger prune --heavy-runs --task <task-id> --apply` 执行。
