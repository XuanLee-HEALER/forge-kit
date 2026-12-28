# 阶段签收与转向

在同一 OPEN 任务中需要独立阶段验收时，显式执行 start。未执行阶段命令的任务沿用既有流程。阶段 ID 格式为 `[A-Za-z0-9][A-Za-z0-9_-]*`（如 `p1`、`stage-2`）；start 的 `--id` 和 pivot 的 `--to` 须在任务历史中唯一。最多一个 ACTIVE 阶段；标题和签收摘要必须非空。所有阶段子命令支持 `--json`。写命令省略目标参数时覆盖全部挂接，也可用成对的 `--repo <repo> --branch <branch>` 选择单个合法挂接。

```sh
forge ledger phase start "$TASK" --id p1 --title "第一阶段" \
  --scope "范围" --exit-criteria "验收条件"
forge ledger phase status "$TASK" --json
forge ledger phase list "$TASK"
```

`--exit-criteria` 可重复。按当前活动阶段逐仓提交和评审，先查 review-plan，按派发范围完成必需角色实际通过的评审并处置 blocked、incomplete。默认评审范围从最新有效签收点起算；合法签收链跨重冻保留，未签收提交仍须按实际覆盖核对。

活动阶段可执行配置中的单个或多个验证阶段，重复 `--stage` 会连同所有上游依赖按配置顺序去重运行。以下 ID 仅示例，实际取实例配置。

```sh
forge verify --task "$TASK" --stage build --stage unit
forge ledger phase checkpoint "$TASK" --id p1 --summary "已验收结果" --next "后续范围"
```

checkpoint 仅接受 ACTIVE 阶段，若指定 `--id` 须匹配当前 ID（可省略），要求规格与锁测无漂移且 FROZEN、各目标实时 HEAD 对应本阶段评审完整通过和阶段或全量验证通过。目标全部通过后原子签收。签收后可 start 下一阶段，也可从 ACTIVE 或 CHECKPOINTED 转向。

最近一次有效 `PHASE_CHECKPOINTED` 是评审会话窗口边界，失败的 checkpoint 不构成边界。同阶段 R1→R2 按实际覆盖和 blocker 来源优先 `followup_task` 续接相关会话，运行中的会话用 `send_message`。有效签收后先保全原稿、合法签收和账本证据，关闭或退役旧 controller 及全部子评审（含 standard 直派会话），下一阶段按最新 review-plan 以 `fork_turns="none"` 新派 controller 或直接 reviewer，controller 同样新派子评审。交接仅提供冻结规格、有效签收与处置摘要、证据位置、实际可登记范围，不继承旧 UUID、聊天历史或大载荷。未决阻断和覆盖要求仍有效。媒体等大载荷分批抽检按 review 的独立短寿会话特例执行。

```sh
forge ledger phase pivot "$TASK" --reason "转向原因" --to p2 --title "第二阶段"
```

pivot 可用重复 `--supersede-decision <seq>` 作废当前有效决定；默认保留合法签收链，显式 `--invalidate-checkpoints` 将对应目标签收链回退至任务基线并保留历史。改变冻结业务承诺仍经操作者确认、amend 和重冻。转向与修订可按实际次序执行，均须核对新阶段规格及基线。

最终候选另行执行 `forge verify --task "$TASK" --mode all`（省略 `--stage`），核对当前冻结、策略、实时 HEAD 和所有必需配置阶段的有效结果。即使全部阶段已签收或定向验证恰好覆盖完整配置，readiness 和 close 仍要求任务级全量验证通过及其他既有门禁。
