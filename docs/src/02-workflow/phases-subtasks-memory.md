# 6. 阶段签收、父子协作与长程记忆

读模型先实现活跃和历史任务物化（将原始数据计算为快照，`dac8f4bd`），再建立异步模型（`2cf09de4`），随后修复数据库身份隔离（`35af0291`）并补测试。可据此划分阶段，历史提交未证明当时执行过阶段签收。

## 同一任务的阶段检查点

检查点（Phase Checkpoint）将阶段验收成果固定到任务历史。例如可先完成异步快照层，在界面联调前保存有效评审和验证证据。

```sh
forge ledger phase start read-model --id p1 --title "异步读模型"
forge ledger phase status read-model --json
```

最多一个 ACTIVE 阶段，ID 在任务内唯一。起点取基线或有效签收链末端，写操作默认选全部合法挂载，也可成对指定 `--repo`、`--branch`。

活动阶段评审后，可定向验证实例已有的 build、unit 及其依赖。联调、暂停 PR 更新或下一轮修订前，证据齐备即可签收。

```sh
forge verify --task read-model --stage build --stage unit
forge ledger phase checkpoint read-model --id p1 --summary "异步层验收摘要" --next "界面联调"
```

签收要求规格与测试锁无漂移，当前各仓从阶段起点到实时 HEAD 的必需角色均获完整通过，无未解决阻断或缺证；还需要与当前阶段、冻结、策略和 HEAD 对应的真实验证见证。事件 `PHASE_CHECKPOINTED` 保存起止版本、相关回执序号、冻结轮及摘要。

方案调整可从 ACTIVE 或 CHECKPOINTED 转入新阶段。例如联调发现数据库身份问题后登记转向。

```sh
forge ledger phase pivot read-model --reason "先处理数据库身份隔离" --to p2 --title "身份隔离"
```

转向默认保持有效签收链，显式 `--invalidate-checkpoints` 会使对应目标链回退到任务基线；通过 `--supersede-decision` 可指定失效决定。`amend` 和重冻后仍保留合法签收前缀，后续提交必须继续补齐评审覆盖。若承诺发生变化，仍需人工确认、修订和重冻；最终关账需要独立的 `forge verify --task read-model --mode all`（不带 `--stage`），阶段通过无法代替这一门槛。

## 沿原账继续还是开子任务

数据库隔离回归属于读模型既有目标内的修复，通常沿原账和原分支继续。如果操作者明确要求另做一个独立兼容增量，可用 `$subtask`，先选择活跃顶层父任务、确认增量范围，再确认推荐的规格深度。

| 条件 | 推荐深度 |
| --- | --- |
| 计费、权益、鉴权、并发锁、跨存储事务、破坏性 API/数据库迁移、核心状态机、跨仓协调，超过 200 行手写生产代码，或操作者要求 | full |
| 同时满足单仓局部小增量（约不超过 200 行手写生产代码或不超过 5 个手写生产文件）、局部或纯增量低风险、单份 scope 可表达正反验收 | targeted |
| 其他 | full |

强制 full 的条件优先，超过 200 行即使只有五个以内文件也不能选 targeted。三项轻量条件须同时成立，以 `scope.md` 记录范围与验收，操作者确认深度。

子任务在独立短分支中完成冻结、评审、验证及关账，终点限定为 local、push 或 fat 并受实例授权约束；子任务不能嵌套。已有父挂载时，子分支须从可核实的父分支提交起步，并排除父分支、main、master 及仓默认分支名。

原父会话拥有集成权，父任务须为 OPEN。若已移交（HANDED_OFF），原父会话先执行 `forge ledger resume read-model` 恢复 OPEN，保留会话归属。已有仓先将关账子 HEAD 纳入父分支祖先链，再用 absorb（吸收，登记成果及适用证据）；未挂载仓可接管子分支。放弃剩余成果须登记原因。

```sh
forge ledger absorb read-model --child compatibility --repo .
# 或者按实际处置决定
forge ledger absorb read-model --child compatibility --discard --reason "不再需要该增量"
```

引擎核对子任务事件链、关账快照、父会话和实际 Git 关系，squash 或 cherry-pick 可能无法证明原子 HEAD 已纳入父分支。吸收后评审按提交图计算覆盖，验证与锁测试基线按关账来源和父候选的适用条件重新核验。

## 长任务接力

物化、异步层和回归测试分批提交后，对话摘要可能丢失细节。Task Memory 从账本重算简报，Relay（会话接力点）保存主会话暂停时的进度、各仓实际 HEAD 及冻结序号。

```sh
forge ledger memory read-model --json
forge ledger relay read-model --summary "已完成异步层" --next "核对界面联调"
```

Relay 成功后才能关闭旧主会话，启动新会话执行 `$ready`。先查任务、工作树、实际 Git HEAD 和最新规格，再用记忆的冻结与证据；`repos[].head_sha` 是账本绑定，`repos[].live_head_sha` 是当前可读取的 checkout HEAD。

冻结、修订、决定、阶段签收或 HEAD 变化可能使旧接力变为 `[STALE]`。JSON 中保留 `relay.stale_reasons` 和历史内容；紧凑简报只给过期提示，优先显示当前阶段及核心状态。如果实时 HEAD 不可读，应先恢复 checkout 定位。

会话压缩通过 Hook 恢复规则与记忆，普通启动的聚焦记忆预算为 4096 字节，`SessionStart(source=compact)` 的总输出预算为 4500 个 UTF-8 字节。独立 `PostCompact` 使用 16384 字节本地规则预算，分别通过 `hookSpecificOutput.additionalContext`（压缩后的 SessionStart）和 `systemMessage`（PostCompact）输出；空间不足时按实际任务重新读取完整记忆和本地约定。

实现入口见 `src/ledger/phase/`、`absorb/`、`memory/`、`relay/relay-projection.ts` 及 `src/hooks/post-compact.ts`。
