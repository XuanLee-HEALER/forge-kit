# 6. 阶段检查点、父子协作与长程记忆

长任务可能经历多次会话交接，订单查询的服务实现、页面联调和验收也可能分批推进。后续会话须知道哪些行为已验收、哪些版本仍需核对，以及下一步由谁负责，否则容易重复工作或遗漏尚未解决的问题。

## 同一任务的阶段检查点

检查点（Phase Checkpoint）将阶段验收成果固定到任务历史。例如可先完成服务端筛选，在页面联调前保存有效评审和验证证据。

```sh
forge ledger phase start order-filter --id p1 --title "服务端状态筛选"
forge ledger phase status order-filter --json
```

同一任务最多只有一个进行中的阶段（ACTIVE），ID 在任务内唯一。起点取基线或有效检查点序列末端，写操作默认选全部合法挂载，也可成对指定 `--repo`、`--branch`。

当前阶段评审后，可定向验证实例已有的 build、unit 及其依赖。联调、暂停 PR 更新或下一轮修订前，证据齐备即可记录检查点。

```sh
forge verify --task order-filter --stage build --stage unit
forge ledger phase checkpoint order-filter --id p1 --summary "服务端筛选验收摘要" --next "页面联调"
```

记录检查点要求规格与测试锁无漂移，当前各仓从阶段起点到实时 HEAD 的必需角色均获完整通过，无未解决阻断或缺证。同时需要与当前阶段、冻结、策略和 HEAD 对应的真实验证见证。事件 `PHASE_CHECKPOINTED` 保存起止版本、相关回执序号、冻结轮及摘要。

方案调整可从进行中（ACTIVE）或已记录检查点（CHECKPOINTED）的阶段转入新阶段。例如联调发现查询权限问题后登记转向。

```sh
forge ledger phase pivot order-filter --reason "先确认查询权限边界" --to p2 --title "查询权限核对"
```

转向默认保持有效检查点序列，显式 `--invalidate-checkpoints` 会使对应目标的检查点序列回退到任务基线，通过 `--supersede-decision` 可指定失效决定。`amend` 和重冻后仍保留有效检查点前缀，后续提交必须继续补齐评审覆盖。若承诺发生变化，仍需人工确认、修订和重冻；最终关账需要独立的 `forge verify --task order-filter --mode all`（不带 `--stage`），阶段通过无法代替这一门槛。

## 沿原账继续还是开子任务

筛选条件导致不可见订单出现，属于订单筛选既有目标内的缺陷，通常沿原账和原分支继续。如果操作者明确要求另做一个独立兼容增量，例如新增订单来源筛选，可用 `$subtask`，先选择活跃顶层父任务、确认增量范围，再确认推荐的规格深度。

| 条件 | 推荐深度 |
| --- | --- |
| 计费、权益、鉴权、并发锁、跨存储事务、破坏性 API/数据库迁移、核心状态机、跨仓协调，超过 200 行手写生产代码，或操作者要求 | full |
| 同时满足单仓局部小增量（约不超过 200 行手写生产代码或不超过 5 个手写生产文件）、局部或纯增量低风险、单份 scope 可表达正反验收 | targeted |
| 其他 | full |

强制 full 的条件优先，超过 200 行即使只有五个以内文件也不能选 targeted。三项轻量条件须同时成立，以 `scope.md` 记录范围与验收，操作者确认深度。

子任务在独立短分支中完成冻结、评审、验证及关账，终点限定为 local、push 或 fat 并受实例授权约束；子任务不能嵌套。已有父挂载时，子分支须从可核实的父分支提交起步，并排除父分支、main、master 及仓默认分支名。

原父会话拥有集成权，父任务须为 OPEN。若已移交（HANDED_OFF），原父会话先执行 `forge ledger resume order-filter` 恢复 OPEN，保留会话归属。已有仓先将关账子 HEAD 纳入父分支祖先链，再用 absorb（吸收，登记成果及适用证据）；未挂载仓可接管子分支。放弃剩余成果须登记原因。

```sh
forge ledger absorb order-filter --child order-source-filter --repo .
# 或者按实际处置决定
forge ledger absorb order-filter --child order-source-filter --discard --reason "不再需要该增量"
```

引擎核对子任务事件链、关账快照、父会话和实际 Git 关系，squash 或 cherry-pick 可能无法证明原子 HEAD 已纳入父分支。吸收后评审按提交图计算覆盖，验证与锁测试基线按关账来源和父候选的适用条件重新核验。

## 长任务接力

服务端实现、页面联调和回归测试分批提交后，对话摘要可能丢失细节。Task Memory（任务记忆）从账本重新推导任务状态、逐仓评审、验证、父子关系及有效决定，向接手者提供当前事实。Relay（会话接力点）由主会话登记暂停时的进度、各仓实际 HEAD 及冻结序号，补充任务的下一步安排。

```sh
forge ledger memory order-filter --json
forge ledger relay order-filter --summary "已完成服务端筛选" --next "核对页面联调"
```

Relay 成功后可手工启动新主会话执行 `$ready order-filter`。在 Rex 中可用 `--spawn` 自动派生，也可用 `forge rex relay order-filter` 消费当前有效接力记录。两种方式共享账本见证和防重状态，具体用法见 [Rex](../03-control-plane/rex.md#自动接力与定向移交)。

同一工作台、任务和 `relay_seq` 至多派生一次。只有新窗格和对应的独立 Codex 会话均已就绪，回执才显示 `spawned`，旧会话保持打开。已派生或结果不确定时禁止盲目重发；明确未创建时可重试，或手工执行 `$ready order-filter`，下一有效序号独立处理。

自动化失败不撤销已提交的接力记录，任务仍为 OPEN。接手者先查任务、工作树、实际 Git HEAD 和最新规格，再用记忆的冻结与证据；`repos[].head_sha` 是账本绑定，`repos[].live_head_sha` 是当前可读取的 checkout HEAD。

冻结、修订、决定、阶段检查点或 HEAD 变化可能使旧接力变为 `[STALE]`。JSON 中保留 `relay.stale_reasons` 和历史内容；紧凑简报只给过期提示，优先显示当前阶段及核心状态。如果实时 HEAD 不可读，应先恢复 checkout 定位。

任务记忆同时标识证据结果与新鲜度，`fresh` 表示事实绑定无可见缺口，其结果仍可能是失败。旧版本的证据可能显示为 `stale`，尚未取得的证据显示为 `missing`，接手者应据此定位需要完成的工作。

会话压缩后，Hook 会恢复工作台规则和当前任务记忆。普通启动及压缩恢复（`source=compact`）的 `SessionStart` 通过 `hookSpecificOutput.additionalContext` 注入相应上下文，独立的 `PostCompact` 则通过 `systemMessage` 输出恢复信息。输出空间有限时，简报仍以当前任务为中心，详细证据及本地约定需要重新读取。

实现入口见 `src/ledger/phase/`、`absorb/`、`memory/`、`relay/relay-projection.ts` 及 `src/hooks/post-compact.ts`。
