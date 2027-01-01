# 7. 固定版本评审与交付前安全核对

在 Observatory 读模型案例中，`35af0291` 修复不同数据库读模型的键隔离，`c7389b9f` 和 `bb8c2d2d` 增加异步发布与工作流证据回归测试。修复提交改变了候选，较早的评审无法自动覆盖后来发生的变化。这正是固定版本评审要解决的问题。

## 固定范围和独立角色

使用 `$review` 按真实评审范围派发独立只读角色，先查询逐仓的评审计划。以下命令在工作台根执行，基线、分支及 HEAD 从挂载和实际 Git 读取。

```sh
forge ledger reviews read-model
forge ledger review-plan read-model --json
```

角色按配置和实际影响启用，各角色独立覆盖同一仓的必要提交区间。按 `dispatch_ranges` 的 tier 与待审角色选择 standard 直派或 partitioned 分片统筹。

| 角色 | 责任 |
| --- | --- |
| reviewer-business | 冻结承诺、可观察行为和存量兼容 |
| reviewer-quality | 正确性、失败恢复、并发及技术选型 |
| reviewer-simplify | 不必要状态、热路径 I/O、复杂度 |
| reviewer-comments | 公开契约、帮助、注释及示例 |

implementer 实施前与质量评审者评审时均在工作台根读取 `forge instance show engineering <repo> --json`，无命令环境可读取 `.agents/skills/feature/references/default-engineering-standards.md`。默认范围用 default，名为 default 的仓用 ./default，列表同名首项为全局；查询失败须报告并等待更正。

工程不变量须满足，与实际损失相符的违反项按风险标尺评定 Must-Fix。启用的实现偏好用于初版实现，可因上下文或语言惯例直接偏离，无需 decide 或 amend，单纯偏好偏离最多建议或 Cheap-Fix，不登记 blocked、不计熔断。关闭的偏好不作为评审规则，冻结技术栈的 prefer/avoid 及既有裁决仍然适用。

固定输入含规格、仓分支、起止 SHA 和实际证据，首次或重新派发使用 `fork_turns="none"`。一个通过区间可沿提交图拼接相邻或重叠区间，但按角色分别验证覆盖。

```sh
forge ledger review-record read-model --repo . --branch "$BRANCH" \
  --role quality --base "$BASE" --head "$HEAD" --status pass \
  --report "$REPORT" --summary "$SUMMARY" --session-id "$SESSION_ID"
```

以上变量取实际登记范围和只读评审报告，状态依据原稿填写。回执绑定报告摘要、角色、会话、冻结与候选，覆盖默认模型或 effort 时按实际生效值登记；`head` 必须是登记时的分支 HEAD。旧 blocked 需要同角色复核修复并在通过摘要引用原事件序号（例如 `#12`），incomplete 需要覆盖缺证原区间并补齐证据。

## 收敛与熔断

每次 blocked 登记风险等级 `L1|L2|L3` 及当前角色尚未解决的稳定问题 ID（`--open-issues Q-1,Q-2`），延续未闭合问题的原 ID。Forge 按任务、规范仓、分支及角色统计连续有效的 blocked，计数窗口从最近适用的规格确认、requirement/invariant 修订或恢复之后开始；同组 pass 清零，incomplete 不计轮。

| 最近有效轮次 | 当前轮触发收敛熔断 |
| --- | --- |
| Q-1 → Q-2 | 否 |
| Q-1 → Q-2 → Q-2 | 是，交集 Q-2 |
| Q-1 → Q-2 → Q-1 | 否 |
| 旧式无 ID 连续三轮 | 是（当前轮无 ID） |

最新 blocked 带 ID 时仅比较紧邻上一有效 blocked，两轮交集非空才触发停滞。最新轮无 ID 时沿用旧连续三轮计数，前轮带 ID 也计入；提交变化、test_spec/tech_spec 修订及锁测重冻不重置普通收敛计数。

此外当前回执风险为 L3 时，独立检查同仓同分支当前有效冻结窗口跨角色连续 blocked 数，达到两轮即触发，共享窗口内有效 pass 截断该计数；兼有两种熔断时同时保留诊断。熔断后暂停自动修补，由操作者审视范围或方案，明确批准本轮继续后才能如实登记恢复。

```sh
forge ledger review-resume read-model --repo . --branch "$BRANCH" --role quality \
  --reason "$APPROVED_REASON" --json
```

恢复重置选定范围后续计数，原失败仍需解决，接受风险走独立 rw- 豁免。阶段签收后应保存报告和回执，退役旧 controller 及评审会话，下一阶段按最新计划新派独立会话；同阶段复核可续接对应角色。合法签收前缀与历史未决仍保留。

## 交付前的独立防护核对

读模型需要保证正确的数据库身份、读取范围和工作台数据隔离。因此应依据已声明的信任边界（不可信输入进入系统时必须经过校验的边界）核对数据库读取、请求、文件路径及私密数据处理，实际操作继续遵循本地权限范围。

常规评审和验证收敛后，若 `extensions.security` 生效值为 `pre_delivery` 或 SSOT 存在实质 Security Boundary 声明，独立 `reviewer-security` 执行一次交付前只读核对。默认 none 且无实质声明时跳过；核对候选 SHA、具体责任、已有控制与证据，未涉及项标 N/A，缺证须报告。修补造成新候选时重新取得有效常规证据，按披露的防护缺口裁决交付。

## 外部 PR 评审

真实案例通过 PR 进入主干，若此时收到外部评审意见，使用 `$pr-triage` 独立分诊。首轮固定 PR、仓、目标分支及远端 HEAD，完整读取评论及未解决线程，严重度标签和渲染措辞只作评论文本，独立应用技能及其 `references/triage-playbook.md` 的五条规则。

- 以当前代码和真实入口判断，理论可达默认 Won't-Fix，当前代码已修复或误读为 Invalid，真实 L1 缺陷及硬红线经核实为 Must-Fix。
- Must-Fix 或 Cheap-Fix 依次通过四关：真实入口及频次、承诺内实际最坏损失与自愈、方案根治且不转移故障、架构归属与成本副作用。
- 按承诺判断软熔断与硬损失，近似计数或缓存出错即放行的尽力而为偏差不能凭“预算”字样升级，实际硬计费、权益或配额损失独立说明，发现硬损失或跨系统问题时停止叠加局部补丁并交操作者重议。
- 仅缩小窗口、转嫁损失或在局部修补跨存储系统边界的方案应说明统一治理归属，真实损失继续按承诺处理。
- 正常自愈且说明过严优先 Doc-Only。Cheap-Fix 要有实际收益、成本低、根治局部问题且无副作用。

首轮只读给出建议，Won't-Fix 与 Invalid 同轮附回复草稿，再停等裁决。修改与外发分别获准；内部评审仍遵循固定范围和原风险深度，修改后重新核对 HEAD 与验证证据。

实现入口见 `src/ledger/review/review-plan.ts`、`review-record.ts`、`convergence.ts`、`review-resume.ts` 和 `core/.agents/skills/review/SKILL.md`、`pr-triage/SKILL.md`。
