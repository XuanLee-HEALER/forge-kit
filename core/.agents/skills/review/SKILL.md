---
name: review
description: 需要独立审查固定版本的变更或复核修复时，查看历史并选择角色，输出独立评审结果。
---

# 独立评审

请操作者在主会话聊天框单独发送一行纯文本审批指令。禁止使用 `request_user_input` 或 `request_user_input_async` 收集 Forge 审批短语。

1. 派发前运行 `forge ledger reviews <task-id>` 和 `forge ledger review-plan <task-id> --repo <repo> --branch <branch> --json`。核对冻结规格、挂载、基线、固定候选 HEAD、完整路径、必需角色、已审范围和未决项。复核也核对实际拟审的 `--base` 与 `--head`。
2. `standard` 默认仅派发 `forge ledger readiness` 算出的必需角色，即 `required_roles` 和命中的 `role_triggers`。不默认附带 `reviewer-simplify`，仅在大型重构、性能专项或操作者要求时额外追加，策略要求时照常派发。Root 任务书注明工作台根、repo、分支、固定 base/head、冻结轮和规格、计划中的完整范围及必需角色、历史摘要和报告路径。自举评审给候选检出的标尺路径。用 Codex 原生 `spawn_agent` 按角色名派发，首轮用 `fork_turns="none"`。规格与用例使用 `reviewer`。
3. `standard` 由 Root 直接并行派发必需角色。无必需角色时选择一个适用角色。业务、实现和接口文档分别由 `reviewer-business`、`reviewer-quality` 和 `reviewer-comments` 评审。接口文档使用[接口文档标尺](references/api-doc-rubric.md)。审稿人返回完整 Markdown 原稿。
4. `partitioned` 由 Root 只派一个只读 `review-controller`。按下文完成分片与综合，Root 收稿后回答未决项并逐角色登记。各角色均遵守[风险标尺](references/risk-rubric.md)和下文的阻断、熔断规则。

## 分片与综合

controller 按语义依赖和冻结承诺划分 2–4 个 Lane。每片通常含 15–25 个手写文件，少量大文件按符号或职责划分。列出全部路径的片区归属、界面、覆盖及排除依据。超大范围或槽位不足时分批覆盖。规模排除项仍纳入完整范围和角色触发核对。

controller 按批并行派发全局 `reviewer-business`、适用的 `reviewer-comments`、其他必需全局角色及各 Lane 的 `reviewer-quality`。各 worker 使用独立上下文和固定范围。片区质量 worker 仅读本片及其一跳邻域，跨片线索交 controller。controller 独立执行 Verification & Synthesis Pass，按固定代码、调用链和冻结契约逐项反证，核对跨片影响，合并同因意见，剔除误报、纯风格及已有问题。唯一综合报告按角色列结论、证据位置、影响、可达条件、风险、候选取舍、覆盖缺口。缺失原生会话、片区或关键材料，或无法裁定时，相关角色标为 `incomplete`。

Root 保存原生会话返回的 `lane-<n>.md`、各全局角色原稿、`synthesis.md`、清单及逐角色分节 `<role>.md` 到 `.workbench/runs/<task-id>/review-lanes/<head>/<controller-uuid>/<round>/`，每轮使用新目录。清单绑定 task、repo、branch、freeze_seq、base/head、角色、Lane、父子 UUID、派发和收稿时间、实际模型及 effort。每份分节引用综合报告及对应原生会话。全局角色登记各自 UUID，quality 登记作出最终质量裁定的 controller UUID，并在分节和清单列出全部质量 worker UUID。各 Lane 原稿只作为候选证据。覆盖默认模型或 effort 时按实际生效值登记。

## 登记与复核

```bash
risk_args=()
if [[ "$STATUS" == blocked ]]; then
  risk_args=(--risk "${RISK:?选择 L1、L2 或 L3}")
fi
actual_args=()
if [[ -n "${MODEL:-}" ]]; then actual_args+=(--model "$MODEL"); fi
if [[ -n "${EFFORT:-}" ]]; then actual_args+=(--effort "$EFFORT"); fi
forge ledger review-record "$TASK" --repo "$REPO" --branch "$BRANCH" \
  --role "$ROLE" --base "$BASE" --head "$HEAD" --status "$STATUS" "${risk_args[@]}" \
  --report "$REPORT" --summary "$SUMMARY" --session-id "$SESSION_ID" "${actual_args[@]}"
```

`--session-id` 填原生会话 UUID，禁止填写角色路径。可读 rollout 提供的可靠起止时间和耗时会进入 meta，离线缺失时仍可登记。

登记角色为 business、quality、simplify 或 comments。`review-record --status blocked --risk L1|L2|L3` 必须选择一个等级；pass 和 incomplete 须省略 `--risk`。用 `ledger reviews` 查看序号和风险等级。

修复后先查历史。同一冻结轮且原会话可续聊时，必须优先唤回首轮审稿人复核 H1..H2。用 `followup_task` 在原会话唤回已完成的审稿人，或用 `send_message` 联系仍在审查的审稿人，禁止逐轮用 `spawn_agent` 做全量评审。standard 由 Root 唤回必需角色和受影响角色。partitioned 由 Root 按原 UUID 唤回 controller，再由其唤回相关全局会话和 Lane。提供上次实际审到的 H1、候选 H2、问题序号和修复范围。复核增量、历史未决和跨片影响，重新综合，按本轮实际区间和原生 UUID 登记。必要会话无法恢复或规格 amend 时，以独立上下文重新派发受影响角色，全审任务基线至候选。原会话不可续聊或规格 amend 后，用 `fork_turns="none"` 新开会话，任务书要求全审任务基线至 HEAD。操作者改写已审历史时按 amend 和重冻流程从基线重审。

解除失败时，在 `--summary` 中逐项引用同角色原失败序号（如 `#12`），在报告中给出复核证据。`blocked` 可在核验修复的增量中解除，若起点晚于原失败 HEAD，说明跳过区间及核验依据。`incomplete` 须在原会话扩大范围，复核原失败报告的完整区间并补齐缺证区间的证据，再登记通过报告。

登记结果出现 `circuit_breaker.triggered: true` 时立即停止自动续修。`reason=convergence_stalled` 表示同任务、规范化 repo、分支、角色连续至少三轮有效 blocked（任意 L1/L2/L3），请操作者审视上游抽象或范围边界。独立 L3 熔断仍适用。说明触发前提、损失和修复代价，由操作者决定是否继续修复或接受适用的当前 L3 边界。接受时用 `forge ledger waiver create --task <id> --repo <repo> --review <seq> --reason "<接受理由与触发前提>" --revisit "<重议条件>"` 申请，由操作者在主会话单行发送 `批准 rw-...` 或 `approve rw-...`，再核对 readiness。批准只解除精确 HEAD 和冻结轮上该条阻断并计入适用的已审范围，无需重冻或重审。撤销、提交或重冻后旧批准失效。实际改变冻结承诺时仍按 amend 流程处理。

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

每个必需角色须在当前冻结周期内沿 Git 祖先链连续覆盖基线至交付 HEAD 的非空差异，后续修复可由该角色增量复核。相接或重叠的同角色已审区间可以拼接。无策略或无必需角色时，至少一个角色完成上述覆盖即可。所有已启动角色的失败都须解除。
