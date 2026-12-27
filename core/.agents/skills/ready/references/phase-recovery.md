# 阶段恢复核查

仅在 task memory 显示 Phase 时补充以下核查。未启用的任务采用普通恢复流程。

- 读取 `forge ledger phase status <task-id> --json` 与 `phase list`，核对当前 ID、ACTIVE/CHECKPOINTED/PIVOTED、逐仓最新有效签收 SHA、转向原因、被作废的决定和失效历史。
- 阶段 start、checkpoint、pivot 后旧 Relay 标为 `[STALE]`，以最新账本、活跃决定、冻结和实时 HEAD 恢复进度。压缩 Hook 优先保留 Phase 摘要。
- 按 `review-plan` 核对最新有效签收点后的增量评审范围，作废签收链时回到任务基线。活动阶段定向验证用重复 `--stage`，核对实际结果与当前阶段绑定。
- 签收只推进阶段进度，最终仍需当前冻结、策略和实时 HEAD 对应的任务级全量验证（`forge verify --mode all`，省略 `--stage`）及其他既有门禁。接续时明确列出缺少的最终验证。
