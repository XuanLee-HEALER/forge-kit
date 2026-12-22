---
name: review
description: 需要独立审查固定版本的变更或复核修复时，查看历史并选择角色，输出独立评审结果。
---

# 独立评审

请操作者在主会话聊天框单独发送一行纯文本审批指令。禁止使用 `request_user_input` 或 `request_user_input_async` 收集 Forge 审批短语。

1. 运行 `forge ledger reviews <task-id>`。核对当前冻结规格、挂载仓与分支、任务基线、待交付 HEAD、已有报告的原始范围和未决项。查看固定 base..head 的实际差异。
2. 默认仅派发 `forge ledger readiness` 计算出的必需角色，即 `required_roles` 和命中的 `role_triggers`，无必需角色时按下文选择一个适用角色。不默认附带 `reviewer-simplify`，仅在大型重构、性能专项或操作者要求时额外追加该角色。`reviewer-business` 审查业务承诺，`reviewer-quality` 审查实现缺陷，`reviewer-simplify` 审查简单性与性能，`reviewer-comments` 按[接口文档标尺](references/api-doc-rubric.md)审查注释、对外接口契约与文档的消费方完备性及与实现的一致性。首轮用 Codex 原生 `spawn_agent` 按角色名派发，每位使用 `fork_turns="none"` 的独立上下文。收稿后保留会话以便复核。默认并行，有依赖时可串行或按指定顺序执行。规格与用例使用命名角色 `reviewer`。
3. 任务书提供工作台根、仓路径与分支、固定 base/head、冻结规格、历史摘要及报告路径。自举评审另给候选检出的标尺路径。复核列出上轮已审 SHA、未决项和修复范围。子代理只读核对代码、调用方和测试，返回完整 Markdown 报告。
4. 主线程依据[风险标尺](references/risk-rubric.md)处理意见。逐角色记录可核验的原生会话 ID、派发及收稿时间与耗时，将报告原样保存后逐份登记。角色或会话无法核验时保留现场，接续到可核验的原生会话。单次覆盖模型或 effort 时登记实际值。

```bash
risk_args=()
if [[ "$STATUS" == blocked ]]; then
  risk_args=(--risk "${RISK:?选择 L1、L2 或 L3}")
fi
forge ledger review-record "$TASK" --repo "$REPO" --branch "$BRANCH" \
  --role "$ROLE" --base "$BASE" --head "$HEAD" --status "$STATUS" "${risk_args[@]}" \
  --report "$REPORT" --summary "$SUMMARY" --session-id "$SESSION_ID"
```

`--session-id` 填原生会话 UUID，禁止填写角色路径。可读 rollout 提供的可靠起止时间和耗时会进入 meta，离线缺失时仍可登记。

登记角色为 business、quality、simplify 或 comments。`review-record --status blocked --risk L1|L2|L3` 必须选择一个等级；pass 和 incomplete 须省略 `--risk`。用 `ledger reviews` 查看序号和风险等级。

修复后先查历史。同一冻结轮内且原会话可续聊时，必须优先续聊所有必需角色及受修复影响的其他角色，唤回首轮审稿人复核 H1..H2。以 `followup_task` 唤回已完成的审稿人，或以 `send_message` 联系仍在审查的审稿人，禁止逐轮重新 `spawn_agent` 做全量评审。给出该角色上次实际审到的 H1、新提交 H2 和对应问题序号，可附简短变更说明或短 diff。按实际审查的 H1..H2 和原会话 ID 登记本轮报告。原会话不可续聊或规格 amend 后，以 `fork_turns="none"` 新开会话全审任务基线至 HEAD。操作者改写已审历史时，走 amend 和重冻流程，从基线重新评审。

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

运行 `forge ledger readiness <task-id> --json`，默认仅派发各仓 `bindings[].required_review_roles` 中的必需角色，即 `required_roles` 和命中的 `role_triggers`。不默认附带 `reviewer-simplify`，仅在大型重构、性能专项或操作者要求时额外追加该角色。例如，完整模式修改了匹配的接口时，上例要求 business、quality、comments 三份覆盖。缺证时命令退出 1，`missing` 指出缺失角色及适用的触发文件。若仓绑定或角色字段缺失，先查看 `missing`，排除配置、检出或 Git 证据问题后重新查询。空数组表示已完成计算且无指定角色。为对应仓、分支及版本登记报告后重查。该查询读取本地实例、任务账本和挂载仓，无需远端凭据。

例如，在已打开并冻结的完整模式任务中，根仓修改了匹配的接口文件，可提取该仓的派发清单：

```sh
forge ledger readiness "$TASK" --repo . --json | jq '.bindings[0].required_review_roles'
# ["business", "quality", "comments"]
```

每个必需角色须在当前冻结周期内沿 Git 祖先链连续覆盖基线至交付 HEAD 的非空差异，后续修复可由该角色增量复核。相接或重叠的同角色已审区间可以拼接。无策略或无必需角色时，至少一个角色完成上述覆盖即可。所有已启动角色的失败都须解除。
