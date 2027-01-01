# 6. 阶段签收、父子协作与长程记忆

读模型改造先建立异步基础，再实现活跃和历史任务的物化（将原始数据计算为可读取快照）；数据库身份隔离修复以及相关测试随后到达。这些实现边界见 `2cf09de4`、`dac8f4bd` 和 `35af0291`，适合用来划分阶段，Git 本身没有记录当时是否使用 Forge 阶段签收。

## 同一任务的阶段检查点

跨多个开发阶段的任务可以登记检查点（Phase Checkpoint），把某一段已经验收的成果固定进任务历史。例如先完成异步快照层，再进行界面联调，在进入下一段前保存合法评审和验证证据。

```sh
forge ledger phase start read-model --id p1 --title "异步读模型"
forge ledger phase status read-model --json
```

阶段最多一个 ACTIVE，ID 在任务历史中唯一。起点是任务基线或合法签收链末端，写操作默认选择全部合法挂载，也可用成对的 `--repo` 和 `--branch` 指定其中一个挂载。

活动阶段实施及评审后，若实例配置中存在 build、unit，可选择它们及其依赖进行定向验证。准备联调、暂停 PR 更新或下一轮修订前，满足证据要求时可签收。

```sh
forge verify --task read-model --stage build --stage unit
forge ledger phase checkpoint read-model --id p1 --summary "异步层验收摘要" --next "界面联调"
```

签收要求规格与测试锁无漂移，当前各仓从阶段起点到实时 HEAD 的必需角色均获完整通过，无未解决阻断或缺证；还需要与当前阶段、冻结、策略和 HEAD 对应的真实验证见证。事件 `PHASE_CHECKPOINTED` 保存起止版本、相关回执序号、冻结轮及摘要。

发现需要调整方案时，从 ACTIVE 或 CHECKPOINTED 状态转入新阶段。例如如果前一段已签收，发现联调必须先解决数据库身份问题，可按实际情况登记转向。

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

强制 full 的条件优先，即使超过 200 行的变化只涉及五个以内文件，也不能选 targeted；三项轻量条件须同时成立。轻量模式用 `scope.md` 表达增量范围及验收，深度由操作者确认。

子任务在独立短分支中完成冻结、评审、验证及关账，终点限定为 local、push 或 fat 并受实例授权约束；子任务不能嵌套。已有父挂载时，子分支须从可核实的父分支提交起步，并排除父分支、main、master 及仓默认分支名。

父会话拥有集成权。已有仓先把关账子 HEAD 纳入父分支祖先链，再使用 absorb（吸收，登记子成果及适用证据）；父任务尚未挂载的仓可以接管子分支。若决定放弃剩余成果，则登记真实原因。

```sh
forge ledger absorb read-model --child compatibility --repo .
# 或者按实际处置决定
forge ledger absorb read-model --child compatibility --discard --reason "不再需要该增量"
```

引擎核对子任务事件链、关账快照、父会话和实际 Git 关系，squash 或 cherry-pick 可能无法证明原子 HEAD 已纳入父分支。吸收后评审按提交图计算覆盖，验证与锁测试基线按关账来源和父候选的适用条件重新核验。

## 长任务接力

异步层、物化层和回归测试分批提交时，对话摘要也会逐渐失去细节。Task Memory 是从账本重算的任务简报；Relay（会话接力点）则保存主会话在某次暂停时的进度、各仓实际 HEAD 和当前冻结序号。

```sh
forge ledger memory read-model --json
forge ledger relay read-model --summary "已完成异步层" --next "核对界面联调"
```

Relay 成功后才能关闭旧主会话，启动新会话执行 `$ready`。接手时应先检查任务、工作树、实际 Git HEAD 和最新规格，再使用记忆里的冻结与证据信息；`repos[].head_sha` 是账本绑定，`repos[].live_head_sha` 是当前可读取的 checkout HEAD。

冻结、修订、决定、阶段签收或 HEAD 变化可能使旧接力变为 `[STALE]`。JSON 中保留 `relay.stale_reasons` 和历史内容；紧凑简报只给过期提示，优先显示当前阶段及核心状态。如果实时 HEAD 不可读，应先恢复 checkout 定位。

会话压缩通过 Hook 恢复规则与记忆，普通启动的聚焦记忆预算为 4096 字节，`SessionStart(source=compact)` 的总输出预算为 4500 个 UTF-8 字节。独立 `PostCompact` 使用 16384 字节本地规则预算，分别通过 `hookSpecificOutput.additionalContext`（压缩后的 SessionStart）和 `systemMessage`（PostCompact）输出；空间不足时按实际任务重新读取完整记忆和本地约定。

实现入口见 `src/ledger/phase/`、`absorb/`、`memory/`、`relay/relay-projection.ts` 及 `src/hooks/post-compact.ts`。
