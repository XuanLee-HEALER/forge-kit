# 7. 固定版本评审与交付前安全核对

订单状态筛选实现后，页面看起来能正常工作，仍需检查清空筛选是否恢复全部可见订单，以及服务端是否始终执行原有权限约束。实现者自行测试容易沿用自己的设计假设，因此应由独立评审者从冻结承诺、真实入口和代码差异核查。

每次评审针对固定提交区间。若实现者随后修复问题，需要核对新增提交及尚未处理的意见，再判断新候选是否已有完整覆盖。

## 固定范围和独立角色

用 `$review` 派发独立只读角色，在工作台根查询逐仓计划。基线、分支及 HEAD 取自挂载与实际 Git，多挂载任务须明确唯一挂载，下例同时指定仓和分支。

```sh
forge ledger reviews order-filter
forge ledger review-plan order-filter --repo . --branch "$BRANCH" --json
```

按配置和影响启用角色，各自独立覆盖同仓必要区间。`pending_ranges` 列出完整覆盖缺口，`dispatch_ranges` 列出当前可派发的固定区间及角色，即使没有待派发区间也须检查独立的 `blockers`。本例先看规模较小的单仓变化，计划标记 standard 时直接派发对应角色。

| 角色 | 责任 |
| --- | --- |
| reviewer-business | 冻结承诺、可观察行为和存量兼容 |
| reviewer-quality | 正确性、失败恢复、并发及技术选型 |
| reviewer-simplify | 不必要状态、热路径 I/O、复杂度 |
| reviewer-comments | 公开契约、帮助、注释及示例 |

implementer 实施前与质量评审者评审时均在工作台根读取 `forge instance show engineering <repo> --json`，无命令环境可读取 `.agents/skills/feature/references/default-engineering-standards.md`。默认范围用 default，名为 default 的仓用 ./default，列表同名首项为全局；查询失败须报告并等待更正。

工程不变量必须满足，冻结技术栈的 prefer/avoid 及既有裁决仍适用。启用的实现偏好用于初版实现，可随上下文或语言惯例调整，无需 decide 或 amend。仅偏好偏离最多提出非阻断建议或低成本修复（Cheap-Fix），不登记 blocked、不计入熔断。关闭的偏好不作为评审规则。

固定输入含规格、仓分支、起止 SHA 与实际证据，首次或重新派发使用 `fork_turns="none"`。通过区间沿提交图拼接相邻或重叠范围，各角色分别验证覆盖。

```sh
forge ledger review-record order-filter --repo . --branch "$BRANCH" \
  --role quality --base "$BASE" --head "$HEAD" --status pass \
  --report "$REPORT" --summary "$SUMMARY" --session-id "$SESSION_ID"
```

变量取实审范围及只读报告，按原稿登记状态。回执绑定报告摘要、角色、会话、冻结与候选，覆盖默认模型或 effort 时按实际生效值登记，`head` 须为分支当前 HEAD。旧 blocked 由同角色复核修复，在通过摘要引用原序号（如 `#12`）；incomplete 须覆盖缺证原区间并补证。

## 风险分级与阻断

常规业务、质量及分片综合评审按系统声明的信任边界和冻结保证级别核对合法入口、承诺的非法输入拒绝及正常失败路径。结合真实用法说明触发频次及依据、可观察损失、现有兜底及恢复成本，并评估修复复杂度。内部不变量失守或可信上游已排除的状态可直接报错或拒绝（Fail-Fast），虚构损坏及纯理论反例不得阻断。

| 风险 | 判定 |
| --- | --- |
| L1 | 预期操作或常见失败 |
| L2 | 自然误操作 |
| L3 | 真实业务路径上不可逆数据损坏、丢失或明确破坏冻结核心不变量等硬红线 |

例如清空筛选是日常操作，若每次清空后仍保留待发货条件，就是 L1 真实缺陷。快速重复点击属于自然误操作（L2），应核对查询结果能否恢复。即使触发罕见，若筛选使操作者读取原本无权访问的订单，也要按冻结权限承诺及实质红线判断。

质量评审依据 `risk-rubric.md`，必须修复的缺陷（Must-Fix）登记 blocked，关键缺证登记 incomplete，实审通过登记 pass。

尽力而为、近似或缓存失败即放行的软熔断偏差本身不构成硬计费、配额或权益错误，有实际硬损失时按受损承诺判定。缩小竞态或网络窗口、遗留其他窗口或转嫁重试的补丁须停止叠加，明确统一治理层并按实际损失交操作者裁决。安全加固进入独立交付前防护核对。

## 收敛与熔断

每次 blocked 登记 `--risk L1|L2|L3` 与当前角色未解决的稳定问题 ID（`--open-issues Q-1,Q-2`），续轮沿用原 ID，pass 和 incomplete 省略风险及 ID。Forge 按任务、规范仓、分支和角色统计连续有效 blocked，自最近适用的规格确认、requirement/invariant 修订或恢复后计数。同组 pass 清零，incomplete 不计轮。

| 最近有效轮次 | 当前轮触发收敛熔断 |
| --- | --- |
| Q-1 → Q-2 | 否 |
| Q-1 → Q-2 → Q-2 | 是，交集 Q-2 |
| Q-1 → Q-2 → Q-1 | 否 |
| 旧式无 ID 连续三轮 | 是（当前轮无 ID） |

最新 blocked 带 ID 时仅比较紧邻上一有效 blocked，两轮交集非空才触发停滞。最新轮无 ID 时沿用旧连续三轮计数，前轮带 ID 也计入；提交变化、test_spec/tech_spec 修订及锁测重冻不重置普通收敛计数。

此外当前回执风险为 L3 时，独立检查同仓同分支当前有效冻结窗口跨角色连续 blocked 数，达到两轮即触发，共享窗口内有效 pass 截断该计数；兼有两种熔断时同时保留诊断。熔断后暂停自动修补，由操作者审视范围或方案，明确批准本轮继续后才能如实登记恢复。

```sh
forge ledger review-resume order-filter --repo . --branch "$BRANCH" --role quality \
  --reason "$APPROVED_REASON" --json
```

恢复重置选定范围后续计数，原失败仍需解决。风险接受须申请 rw- 豁免，向操作者展示原等级、影响、接受理由和重议条件，并取得人工批准。记录阶段检查点后保存报告和回执，退役旧 controller 及评审会话，下一阶段按最新计划派新独立会话。同阶段复核可续接对应角色，保留有效检查点前缀和历史未决。

## 交付前的独立防护核对

订单筛选涉及查询参数和可见订单范围，需要依据已声明的信任边界（不可信输入进入系统时必须经过校验的边界）核对参数处理、服务端权限责任以及返回数据范围。交付前的独立防护核对检查已声明的防护控制及其证据。

常规评审和验证收敛后，若 `extensions.security` 生效值为 `pre_delivery` 或 SSOT 存在实质 Security Boundary 声明，独立 `reviewer-security` 执行一次交付前只读核对。默认 none 且无实质声明时跳过。核对候选 SHA、具体责任、已有控制与证据，未涉及项标 N/A，缺证须报告。修补造成新候选时重新取得有效常规证据，按披露的防护缺口裁决交付。

主会话按问题记录操作者选择和理由，防护核对本身不参与常规评审熔断或自动重派。

## 外部 PR 评审

订单筛选提交 PR 后，收到外部意见时用 `$pr-triage` 独立分诊。固定 PR、仓、目标分支和远端 HEAD，完整读取评论及未解决线程。严重度标签和渲染措辞只作评论文本，按 skill 与 `references/triage-playbook.md` 的五条规则判断。

- 以当前代码和真实入口判断，理论可达默认 Won't-Fix，当前代码已修复或误读为 Invalid，真实 L1 缺陷及硬红线经核实为 Must-Fix。
- Must-Fix 或 Cheap-Fix 依次通过四关：真实入口及频次、承诺内实际最坏损失与自愈、方案根治且不转移故障、架构归属与成本副作用。
- 按承诺判断软熔断与硬损失，近似计数或缓存出错即放行的尽力而为偏差不能凭“预算”字样升级，实际硬计费、权益或配额损失独立说明，发现硬损失或跨系统问题时停止叠加局部补丁并交操作者重议。
- 仅缩小窗口、转嫁损失或在局部修补跨存储系统边界的方案应说明统一治理归属，真实损失继续按承诺处理。
- 正常自愈且说明过严优先 Doc-Only。Cheap-Fix 要有实际收益、成本低、根治局部问题且无副作用。

首轮只读建议，Won't-Fix 与 Invalid 同轮附回复草稿，停等裁决。修改与外发分别获准；内部 `review-plan` 仍按固定 Git 范围选独立评审角色，维持原风险深度。修改后核对 HEAD 与验证证据。

如果订单筛选后来扩展为前端、服务和验收多个仓，固定范围内的代码可能超出一个评审会话能可靠处理的规模。计划标记 partitioned 时应派一个 review-controller 组织工作，下一章解释[分片评审与 Review Controller](partitioned-review.md)如何保留边界覆盖和独立判断。

实现入口见 `src/ledger/review/review-plan.ts`、`review-record.ts`、`convergence.ts`、`review-resume.ts` 和 `core/.agents/skills/review/SKILL.md`、`pr-triage/SKILL.md`。
