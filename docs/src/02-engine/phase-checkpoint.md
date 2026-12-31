# 阶段签收、转向与增量评审

Phase Checkpoint 自 0.13.16 起允许在同一 OPEN 任务中显式登记阶段、签收成果并转向。任务级阶段唯一，证据按仓和分支隔离。
普通任务继续原有生命周期。阶段判断由本地 Git、配置和账本事件确定。

计划内分阶段先确定架构和各阶段验收标准，再施工并用签收点保存有效证据。非预期的整体重写通过 [abandon](ledger-and-evidence.md#废弃任务) 留痕终止旧任务、另开任务，禁止直接修改评审基线 SHA。

## 生命周期

```sh
forge ledger phase start "$TASK" --id p1 --title "第一阶段"
forge ledger phase status "$TASK" --json
forge ledger phase list "$TASK" --json
```

所有阶段子命令支持 `--json`。写操作默认选全部合法挂接，或以成对的 `--repo <repo> --branch <branch>` 选单个挂接。
start 用历史唯一的 ID 和非空标题创建 ACTIVE 阶段，支持 `--scope` 和重复 `--exit-criteria`。
所有阶段 ID 格式为 `[A-Za-z0-9][A-Za-z0-9_-]*`：首字符是 ASCII 字母或数字，其余可含 ASCII 字母、数字、下划线和连字符。例如 `p1`、`phase_2`、`stage-3`。
start 的 `--id` 与 pivot 的 `--to` 均须使用本任务历史中未曾使用的 ID。遇到格式错误或重名时，按上述规则选新 ID 后重试。
各目标的起点为原任务基线或合法签收链末端。最多一个 ACTIVE 阶段。

在活动阶段完成提交和评审后，运行配置中的验证阶段及其依赖。例如实例配置含 build、unit 时可以执行：

```sh
forge verify --task "$TASK" --stage build --stage unit
forge ledger phase checkpoint "$TASK" --id p1 --summary "验收摘要" --next "下一阶段"
```

checkpoint 仅签收当前 ACTIVE 阶段（`--id` 可省略，指定时必须匹配当前 ID；匹配失败可查 phase status 后改正或省略），要求规格和锁测无漂移且 FROZEN、
各选中目标从阶段起点到实时 HEAD 的必需角色完整通过且无未解决 blocked/incomplete，以及当前阶段、冻结、策略、HEAD 匹配的真实验证通过见证。
所有目标通过后一次记录签收，状态为 CHECKPOINTED，保存 base、checkpoint SHA、评审及验证见证序号、冻结、摘要及下一步。
任一检查失败都会拒绝操作。FAT 联调、PR 更新暂停点或下轮 amend 前，若已满足上述条件，建议先签收。

签收后可继续 start 新阶段，或从 ACTIVE/CHECKPOINTED 状态 pivot：

```sh
forge ledger phase pivot "$TASK" --reason "转向原因" --to p2 --title "第二阶段"
```

新阶段为 ACTIVE，源阶段为 PIVOTED。转向可指定 `--scope`、重复 `--exit-criteria`，并用重复的
`--supersede-decision <seq>` 作废本任务当前有效决定。默认保留合法签收链；`--invalidate-checkpoints` 则将对应目标链回退至任务基线并保留失效历史。
业务承诺变更仍须操作者确认、amend 和重冻，转向前后均可按实际次序执行这些操作。

## 双轨证据

- `review-plan` 和 `review-record` 默认采用逐仓最新有效签收点作为增量覆盖基线，显式 SHA 仍须满足 Git 祖先、任务边界和范围约束。实际评审逐段派发以 `review-plan` 的 `dispatch_ranges` 为准。
- 签收前缀必须从任务基线连续、必需角色完整通过、回执有效且处于候选祖先链。amend 和重冻后保留合法前缀，剩余范围按目标仓最新角色水位评审。签收至 HEAD 时无需进行空差异评审，未决项仍须核对。
- `forge verify --stage <id>` 在活动阶段选取配置阶段与依赖闭包，按有效配置顺序去重执行，真实工具回执记录 phase scope、阶段 ID、请求和实际选择列表、策略摘要、冻结及结果。选中的阶段默认实跑并记录增量证明，符合[阶段证据继承](verify-and-fixtures.md#阶段执行回执与失效)条件的原始通过结果可作为后续完整验证的来源。

最终关账须独立完成任务级全量验证：

```sh
forge verify --task "$TASK" --mode all
forge ledger readiness "$TASK" --json
```

最终全量运行省略 `--stage`，回执须匹配当前冻结、策略、实时 HEAD，并覆盖全部按配置应运行的阶段。若配置 `required_profiles`，还须逐个取得对应命名计划的任务级全量证明。显式缩减只有足够的独立有效原始实跑证明时才可采信；详见[命名计划与显式缩减](verify-and-fixtures.md#命名计划与显式缩减)。
仅有阶段证据时 readiness 返回 `ready=false`，close 退出非零并保持任务 OPEN。
阶段定向验证即使覆盖整个配置或阶段签收已达最终 HEAD，也不能替代这项全量要求。
补齐后仍须满足其他既有交付门禁。

## 恢复与历史

start、checkpoint、pivot 分别记录 PHASE_STARTED、PHASE_CHECKPOINTED、PHASE_PIVOTED 事件。
阶段操作后的旧 Relay 标为 [STALE]；task memory 和压缩恢复优先展示当前阶段 ID、状态、有效签收 SHA、转向原因和作废决定数。
ledger status、phase status/list 及 Observatory 共享阶段投影，展示签收链和转向历史，区分失效记录。
