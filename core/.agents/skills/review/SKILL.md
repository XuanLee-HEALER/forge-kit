---
name: review
description: 需要独立审查固定版本的变更或复核修复时，查看历史并选择角色，输出独立评审结果。
---

# 独立评审

Forge 审批短语仅由操作者在有权主会话单独发送一行，或由 Rex 的 Forge: Approve Pending… 面板经操作者明确确认后提交该单行；均须核对既有 UserPromptSubmit 人工见证与账本结果。禁用 `forge ask`、`request_user_input` 或 `request_user_input_async` 收集这些短语。

普通问题和裁决在 Rex 且 `forge rex status --json` 显示 `ask_attemptable: true` 时优先使用同步 `forge ask --json`（参数见 `forge ask --help`），只采用 `answered` 的完整答案。`ask_available: true` 表示客户端能力已证实，Guard 才会强制分流。非 Rex 或原生能力不可用时优先用 `request_user_input` 或 `request_user_input_async`，或单独简短提问并立即结束本轮。取消或超时须尊重操作者意图，禁止代选。

1. 派发前运行 `forge ledger reviews <task-id>` 和 `forge ledger review-plan <task-id> --repo <repo> --branch <branch> --json`。核对冻结规格、挂载、基线、固定候选 HEAD、完整路径、必需角色、已审范围和未决项。`pending_ranges` 列完整覆盖缺口；按 `dispatch_ranges` 的每段可登记 base/head、角色、tier 和 stats 派发，登记终点须为当前分支 HEAD 且树差异非空。`required_roles` 表示整体策略。未显式选择时，顶层范围与规模为首段派发范围，空清单时回退到基线至 HEAD；`dispatch_ranges: []` 表示无区间需派发，仍须独立检查 `blockers`。显式 `--base`/`--head` 只改变顶层范围与规模，保留其他缺口和未决项。子任务只审初始分叉点 P0 至 C_end 的自身差异，引入 P0 后父分支更新时停止派发并恢复合规分支，父任务独占集成及其评审验证。

   仅显式通过 `forge ledger phase start` 启用的任务可使用阶段签收链。先查 `forge ledger phase status <task-id> --json`，核对逐仓有效签收起点及 `review-plan` 的实际范围。合法连续且仍是候选祖先的签收前缀跨重冻保留；`phase pivot --invalidate-checkpoints` 可作废对应签收链并回到任务基线。按目标仓角色水位核对剩余区间，登记活动阶段评审时绑定实际范围。签收至 HEAD 时无需空差异评审，仍需处置未决项。FAT 联调、PR 更新暂停点或下轮 amend 前，若候选全角色通过且阶段及验证见证满足条件，建议用 `forge ledger phase checkpoint` 签收。阶段签收可选。最终任务级全量验证必须通过，阶段定向验证即使覆盖全部配置阶段也不能替代。

   例如，H1..H2 缺口后已有 H2..H3 覆盖，派发 H1..H3，保留原缺口供核对；H1 与 H3 树相同时扩大至任务基线。quality 需从基线全审、business 只需小增量时，分别按各 `dispatch_ranges` 区间的 standard 或 partitioned 分诊派发。
2. `standard` 默认仅派发 `forge ledger readiness` 算出的必需角色中该区间待审角色，即 `required_roles` 和命中的 `role_triggers` 所需补齐的评审。 不默认附带 `reviewer-simplify`，仅在大型重构、性能专项或操作者要求时额外追加，策略要求时照常派发。Root 任务书注明工作台根、repo、分支、固定 base/head、冻结轮和规格、计划中的完整范围及必需角色、角色水位、历史摘要、有效人工处置清单及报告路径。自举评审给候选检出的标尺路径。用 Codex 原生 `spawn_agent` 按角色名派发，首轮用 `fork_turns="none"`。规格与用例使用 `reviewer`。
   完整模式核实账本人工 `SPEC_CONFIRMED` 后才派发两位互盲规格作者，编码前规格评审使用独立 reviewer，同读 SSOT、tech-spec.md、test-spec.md、适用的共同脱敏真机探测事实、生效规则和实际入口，按[五维规格评审框架](references/spec-review-framework.md)与 risk-rubric.md 核对、分流及复核。自举任务书指定候选框架及标尺。主控保持两位作者互盲，按归属回传必要摘要；阻断、歧义或关键缺证未清不得冻结。轻量 scope.md 按框架适用的技术设计、选型和验证设计判据核对。
按实际 diff 分诊：Tier 0 仅文档/配置，核对真实影响；Tier 1 产品代码零差异且仅测试/夹具/验证辅助变化，轻量 quality 核对原断言、覆盖与冻结承诺无弱化，验证受影响部分并继承有证产品阶段；Tier 2 产品代码变化，评审验证受影响契约。除强制检查，因果输入改变或缺有效通过证据才重验，各档均遵守必需角色、覆盖及交付门槛。

3. `standard` 由 Root 直接并行派发必需角色（限该段待审角色）。小增量且无新跨片交互、无须重审基线时，可直接逐角色复核实际缺口，首轮曾分片不构成继续派 controller 的理由。无必需角色时选择一个适用角色。业务、实现和接口文档分别由 `reviewer-business`、`reviewer-quality` 和 `reviewer-comments` 评审。接口文档使用[接口文档标尺](references/api-doc-rubric.md)。审稿人返回完整 Markdown 原稿。
4. `partitioned` 由 Root 只派一个只读 `review-controller`，需分片全审、大增量或有新跨片风险的范围由其统筹。按下文完成分片与综合，Root 收稿后回答未决项并逐角色登记。各角色均遵守[风险标尺](references/risk-rubric.md)和下文的阻断、熔断规则。

报告每项阻断需举证合法业务或协议入口、可达条件、违反的冻结承诺、可观察损失及恢复成本。核对正常失败及已承诺的非法输入拒绝；内部不变量或可信上游已排除的状态允许直接报错或拒绝。虚构损坏数据和纯理论反例不得阻断或标 L3；真实业务路径命中实质红线才可标 L3，安全加固意见移交独立防护核对。全局及独立报告列全本角色当前未闭合问题的稳定 ID，跨轮沿用，闭合移除。

增量报告分列本次区间引入或暴露的问题与先前已审区间内的存量发现，只有前者及历史未决项参与本轮阻断，Root 修复新发现的存量问题须取得操作者授权。审查 addendum.md、派生规格和新增代码时对照 SSOT 核查增补条目及前序承诺，语义冲突列为 blocked，要求通过 requirement/invariant 修订 SSOT 并全量重审受影响范围；已启用阶段时从合法签收前缀末端起审。哈希一致不能代替语义审查。按任务书有效处置清单核对精确报告身份，不重复阻断已接受的问题；后续代码导致更严重回归可作为新问题阻断。

## 外部与端到端验证脚手架

编写外部或端到端脚本前先查 `forge instance show harnesses <repo> --json`。编写远端或浏览器脚本前先做最小真机探针，核实实际路由、DOM、API。自研验证流程强制拆为 setup（建夹具和 lease 清单）、stage（分段执行、独立回执）、teardown（统一回收并核验）；各环节可复用共享底座。禁止失败即全销毁的单体脚本。区分业务断言失败与脚手架自身异常，后者（含超时、选择器和约束错误）连续三次立即停机诊断。

单文件且复用底座的薄脚本，≤200 行及 201–300 行均免预审。其他自研脚手架（包括 >300 行或多文件新框架）运行真实远端前必须通过一轮单角色轻量架构评审，核对底座复用、三段解耦、`forge git drift` 容忍、幂等清理、脱敏及上移为实例底座的必要性。免预审仍须探针和熔断。

## 分片与综合

controller 按语义依赖和冻结承诺划分 2–4 个 Lane。每片通常含 15–25 个手写文件，少量大文件按符号或职责划分。列出全部路径的片区归属、界面、覆盖及排除依据。超大范围或槽位不足时分批覆盖。规模排除项仍纳入完整范围和角色触发核对。

controller 按批并行派发全局待审的 `reviewer-business`、适用的 `reviewer-comments`、其他必需全局角色及待审 quality 的各 Lane `reviewer-quality`。各 worker 使用独立上下文和固定范围。片区质量 worker 仅读本片及其一跳邻域，跨片线索交 controller。controller 独立执行 Verification & Synthesis Pass，限于汇总证据、核对范围与身份、处理分片争议、交界及最终裁决。仅对这些事项所必需的定位做极少量定点反证；禁止重做广度源码阅读、全片重扫、编写批量扫描脚本或接收原始媒体与大二进制载荷。证据不足时请对应 worker 补齐。随后按同样判据合并同因意见，稳定 ID 去重，按角色列全未闭合 ID；换人或换提交不得改变同一问题 ID。从增量阻断结论中剔除误报、纯风格及已有问题中仅属存量的新发现，单列这些存量发现，保留历史未决以及本次区间引入或暴露的问题。唯一综合报告按角色列结论、证据位置、影响、可达条件、风险、候选取舍、覆盖缺口。缺失原生会话、片区或关键材料，或无法裁定时，相关角色标为 `incomplete`。

音频、图像、视频、大型生成语料及同类大载荷的批量 manifest、完整性、哈希/一致性、损坏检测、音文、OCR 等适用检查及脚本核对前置到确定性脚本或构建，由实现或测试环节执行并保存结论和证据定位。评审消费结论和证据位置，禁止向单会话批量输入原始或 base64 载荷。需要直接抽检时由对应 reviewer 子会话按关键、变更、边界分层选择小样本，记录样本选择与证据；多批次或跨阶段每批均以 `fork_turns="none"` 新开独立短寿会话，批次结束退役，此特例优先于同阶段复用。抽检不能替代完整性检查，缺失确定性检查或原稿时标 `incomplete`，保留原生角色、冻结验收及账本覆盖要求。

Root 保存原生会话返回的 `lane-<n>.md`、各全局角色原稿、`synthesis.md`、清单及逐角色分节 `<role>.md` 到 `.workbench/runs/<task-id>/review-lanes/<head>/<controller-uuid>/<round>/`，每轮使用新目录。清单绑定 task、repo、branch、freeze_seq、base/head、角色、Lane、父子 UUID、派发和收稿时间、实际模型及 effort。每份分节引用综合报告及对应原生会话。全局角色登记各自 UUID，quality 登记作出最终质量裁定的 controller UUID，并在分节和清单列出全部质量 worker UUID。各 Lane 原稿只作为候选证据。覆盖默认模型或 effort 时按实际生效值登记。

## 登记与复核

```bash
risk_args=()
if [[ "$STATUS" == blocked ]]; then
  risk_args=(--risk "${RISK:?选择 L1、L2 或 L3}" --open-issues "${OPEN_ISSUES:?填写全部未闭合问题 ID}")
fi
actual_args=()
if [[ -n "${MODEL:-}" ]]; then actual_args+=(--model "$MODEL"); fi
if [[ -n "${EFFORT:-}" ]]; then actual_args+=(--effort "$EFFORT"); fi
forge ledger review-record "$TASK" --repo "$REPO" --branch "$BRANCH" \
  --role "$ROLE" --base "$BASE" --head "$HEAD" --status "$STATUS" "${risk_args[@]}" \
  --report "$REPORT" --summary "$SUMMARY" --session-id "$SESSION_ID" "${actual_args[@]}"
```

`--session-id` 填原生会话 UUID，禁止填写角色路径。可读 rollout 提供的可靠起止时间和耗时会进入 meta，离线缺失时仍可登记。

登记角色为 business、quality、simplify 或 comments。`review-record --status blocked --risk L1|L2|L3` 必须选择一个等级；新流程须另传 `--open-issues Q-1,Q-2`（逗号分隔，逐项 trim，按首次出现顺序去重，区分大小写；空值、空项、内部空白或控制字符拒绝写入）。旧 blocked 调用可省略 ID，pass 和 incomplete 须省略 `--risk` 及 `--open-issues`。用 `ledger reviews` 查看序号和风险等级。

修复后先查历史，重新读取 `forge ledger reviews <task-id>` 与 `forge ledger review-plan <task-id>`，按本轮各 `dispatch_ranges` 的 tier 和角色分诊，核对 `pending_ranges` 与独立 `blockers`。

最近一次有效 `PHASE_CHECKPOINTED` 是评审会话窗口边界，失败 checkpoint 不构成边界；无阶段模式保留普通评审窗口。同一评审窗口内（阶段模式下仅限同阶段，如 R1→R2）且该角色覆盖仍有效、原会话可续聊时，优先用 `followup_task` 在原会话续接已完成的对应审稿人，仍在审查则用 `send_message`；本轮为 partitioned 且 controller 可续接、有效覆盖仍保留时，由 Root 按原 UUID 唤回 controller，再由其依实际缺口唤回或派发受影响的全局会话和 Lane。有效签收后先保存原稿和账本记录，再关闭或退役旧 controller 及全部子评审、旧 standard 直派会话；下一阶段按 review-plan 重新派发 controller 或 reviewer，controller 重新派发其子评审，均显式用 `fork_turns="none"`。仅传递冻结规格、合法签收与处置摘要、证据定位及实际可登记范围，不复用旧 UUID 或继承聊天历史、大载荷。有效签收前缀和历史未决仍保留。

本轮 standard 小增量无新跨片交互及基线重审要求时，Root 直接唤回或重新派发待审角色，逐一补齐实际缺口，首轮分片不绑定复核轮。partitioned 中同阶段小修按未闭环 blocker 来源及实际 H1..H2 差异映射 Lane 文件/符号归属，只续接相关 reviewer-quality 分片和提出问题的全局角色；差异触及其他分片文件或交界契约时才增派受影响片。已通过且未受影响的角色无需随小修全量唤醒。大增量、跨片风险或水位重置需分片全审时，Root 按窗口及有效覆盖判断是否续接 controller，再由其派发相关角色和 Lane。仍须处理新增角色触发、水位重置及实际未审增量和覆盖缺口；必需角色范围证据不足时补审或标 incomplete，禁止将未审范围登记为通过。

提供上次实际审到的 H1、候选 H2、问题序号和修复范围。复核增量、历史未决和跨片影响，重新综合，按本轮实际区间和原生 UUID 登记。多仓仅微调单仓时用 `forge ledger amend <task-id> --repo <repo>`（可重复，省略为全任务）。重冻按各修订的仓及 scope 结算：requirement/invariant 推进四角色，tech_spec 推进 quality/simplify，addendum/test_spec 不推进。完整模式 requirement/invariant 须重新人工确认 SSOT 后重冻；迁移目录先用 amend 的 `--spec-dir <dir>` 声明。水位推进的角色从任务基线全审（已启用阶段的任务可从合法签收前缀末端起审），保留有效覆盖的角色按 review-plan 的 dispatch_ranges 补审（例如 H1..H2），同时核对实际缺口。partitioned 中必要会话无法恢复或规格 amend 后角色水位已推进时，以独立上下文重新派发相关角色，按 review-plan 的实际缺口评审。原会话不可续聊或规格 amend 后角色水位已推进时，用 `fork_turns="none"` 新开相关独立会话，固定实际可登记范围并核查历史未决，只有该角色需要全范围评审时才全审任务基线至候选。计划内分阶段先定架构再施工，使用 Phase Checkpoint 签收。非预期整体重写用 `forge ledger abandon <task-id> --reason ...` 留痕终止旧任务并另开新任务，禁止手改评审基线 SHA。操作者改写已审历史时按 amend 和重冻流程从基线重审。

解除失败时，在 `--summary` 中逐项引用同角色原失败序号（如 `#12`），在报告中给出复核证据。`blocked` 可在核验修复的增量中解除，若起点晚于原失败 HEAD，说明跳过区间及核验依据。`incomplete` 须按上述窗口规则在可续聊的原会话扩大范围，或新派会话扩大范围，复核原失败报告的完整区间并补齐缺证区间的证据，再登记通过报告。

登记结果出现 `circuit_breaker.triggered: true` 时立即停止自动续修。`reason=convergence_stalled` 表示同任务、规范化 repo、分支及角色窗口内，当前有 ID 的有效原生 blocked 与紧邻上轮有共同 ID（`stalled_issues` 为全部交集）；上轮无 ID、无上轮、全部换新或隔轮重现均不触发此分支。当前省略 ID 时沿用至少三轮有效 blocked 的旧规则，含先前带 ID 的轮次。incomplete 和无效记录不计轮。同角色 pass、适用于该仓的规格确认、requirement/invariant 修订及匹配的 review-resume 重置窗口；提交变化、tech_spec/test_spec 修订及锁测重冻不重置。双命中时顶层显示停滞，`l3` 保留独立触发及计数。请操作者审视上游抽象或范围边界。独立 L3 熔断仍适用。说明触发前提、损失和修复代价，由操作者决定是否继续修复或接受风险。仅在操作者针对本轮明确批准继续后，才可按获准的任务、仓、分支和角色执行 `forge ledger review-resume <task-id> --reason <原因>`（目标参数见 `--help`），原因须如实记录本轮授权。禁止代理自行放行。恢复只重置匹配的熔断计数，未解决的评审阻断仍按原规则处理。对 native blocked L1/L2/L3 不修复时用 `forge ledger waiver create --task <id> --repo <repo> --review <seq> --reason "<接受理由与触发前提>" --revisit "<重议条件>" --disposition wont_fix` 申请，原 L3 risk_waiver 用法省略 disposition。审批提示明确原等级、影响、理由和重议条件，L1/L2 及红线不得淡化。只有操作者在主会话单行发送 `批准 rw-...` 或 `approve rw-...` 并经 UserPromptSubmit hook 记录 actor=human 后生效，代理不得自批。核对 readiness。批准只解除绑定 task_id、repo、branch、review_seq、role、report_sha256 的该条阻断并计入适用的已审范围。对精确 HEAD 和冻结轮已满足其余评审覆盖条件的候选，仅为批准该条处置无需重冻或重审。显式撤销或该角色水位越过该评审时失效；无关提交、HEAD 变化和未推进该角色水位的重冻保留效力。实际改变冻结承诺时仍按 amend 流程处理。

## 两阶段防护门控

规格阶段和交付前共用启用判定与[防护标尺](references/security-rubric.md)，按各仓实际边界和排除项适用。

- 在工作台根运行 `forge instance show security <repo> --json`（根仓用 `.`，全局 default，同名仓用 ./default），检查实际 SSOT 的二级章节 `## Security Boundary` 至下个同级或上级标题间的实质责任、资产或输入边界。忽略 fenced code、空标题、示例、纯说明和占位句。生效 mode=pre_delivery 或实质任务声明即启用；未配置或 none 且无实质声明则直接跳过两阶段，无专项阅读、清单、派发或证据负担。启用但缺具体核对目标时，先按 grill 对齐。
- 启用时规格阶段由两位作者独立写适用基础安全不变量和控制点、关键边界反例与证据要求，规格 reviewer 按五维框架与同源防护标尺核对威胁、控制点及反例。开发循环的 business、quality、simplify、comments 职责及评审计划照旧，禁止派发 `reviewer-security`。

## 独立交付前防护核对

仅在门控启用、常规评审和验证已收敛且待交付候选 SHA 稳定时，由 Root 按仓独立核对一次，reviewer-security 不属于常规评审角色或 Lane。

- 给独立只读 Deep `reviewer-security` 新上下文（`fork_turns="none"`），提供目标仓、准确 base/head、差异范围、具体防护目标、完整模式冻结 ssot.md、tech-spec.md、test-spec.md 或轻量模式冻结 scope.md 与生效实例安全边界，以及候选已有实测回执及防护标尺；自举指定候选标尺路径。核对承诺控制点的实际落点、约定反例实测回执与缺口，以及差异有无未预期信任边界、新入口、控制点绕过或未声明暴露面。新增暴露或授权前提漂移回 SSOT 重议。仅核对声明防御及已有证据，禁止漏洞发现、利用路径编制、攻击性测试或外部扫描。
- Root 保存绑定实际核对 SHA 的报告，展示从 SEC-01 起连续编号的白话清单。每项列证据等级、适用前提、影响范围、可选修复方案和忽略后果，无事项时明确记录。操作者可一次自然语言回复选择修复方案、忽略或延期；未明确项继续待决。按既有普通问题路由取得裁决。
- 对每项执行 `forge ledger decide <task-id> --key security:<编号> --summary "<选择、理由、报告指向>"`；无事项保留原报告及门控结果。不得用 review-record 登记 blocked、参与开发熔断或要求逐项 rw-。按操作者选择修复，新候选必须重新取得有效常规评审和验证证据。该独立门控只派一次，修复循环不自动重派；报告保持原核对 SHA，修后证据绑定新候选。缺裁决或有效常规证据时停在交付门。独立防护核对不能替代常规评审或解除其阻断。

## 按实例策略派发

从工作台根运行 `forge instance list --json` 查看生效策略。实例维护者可在 `.workbench/workbench.yaml` 中声明必跑角色。例如：

```yaml
extensions:
  review:
    required_roles:
      full: [business, quality]
      light: [quality]
    role_triggers:
      - role: comments
        globs: ["**/api/**/*.proto", "**/openapi.*", "**/routes/**"]
```

`required_roles` 按账本深度选择。CLI 使用 `--depth full` 或 `--depth targeted`。配置键 `light` 是 `targeted` 的别名，同时声明两者会报错。支持 business、quality、simplify、comments。每个已配置的档位至少列一个角色，重复角色按首次出现顺序保留。

每条 `role_triggers` 规则须提供角色和非空 `globs`。可选 `repos` 是仓名数组，省略或为空时适用所有挂载仓。规则按仓过滤，然后用仓内相对路径及带仓名前缀的路径匹配基线到 HEAD 的实际变更。相同提交树不触发规则。

`globs` 中任一模式命中即追加该角色。无斜杠的模式匹配任意目录的文件名，带斜杠的模式匹配完整路径。`*` 匹配同一目录层内的零个或多个字符，`?` 匹配一个非斜杠字符，`**` 可跨目录，`**/` 可匹配零层目录。方括号和花括号按字面匹配。例如，要覆盖 `api/` 下的 YAML 与 JSON 文件，可写 `globs: ["api/**/*.yaml", "api/**/*.json"]`。

运行 `forge ledger readiness <task-id> --json` 核对最终交付覆盖，standard 默认仅派发 `bindings[].required_review_roles` 给出的必需角色，即 `required_roles` 和命中的 `role_triggers`。不默认附带 `reviewer-simplify`，仅在大型重构、性能专项或操作者要求时额外追加，策略要求时照常派发。`review-plan` 从派发前固定的树差异计算分诊和必需角色。完整模式修改匹配接口时，上例要求 business、quality、comments。缺证时查看 `missing`，空数组表示无指定角色。

每个必需角色须以角色水位有效的证据沿 Git 祖先链连续覆盖基线至交付 HEAD 的非空差异，后续修复可由该角色增量复核。相接或重叠的同角色已审区间可以拼接，即使原始冻结轮不同。无策略或无必需角色时，至少一个角色完成上述覆盖即可。所有已启动角色的未处置失败都须解除。有效处置仅解决对应阻断，其他覆盖缺口和独立门禁仍须满足。
