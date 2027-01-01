# 5. 规格对齐、独立派生与冻结

读模型改造中的一个关键问题是，当后台正在重新计算工作流证据时，页面究竟应该等待，还是可以立即显示已有快照？提交 `2cf09de4` 建立异步模型及水位，后续测试覆盖快照发布、隔离和刷新条件。这类变化需要先约定调用方可以观察到的行为。

## 先确认承诺

以 `$grill` 对齐目标和边界，形成 SSOT（Single Source of Truth，单一承诺来源）。本例适合完整模式：应明确首次读、已有快照、刷新失败及多数据库隔离的行为，并规定哪些条件必须通过实际服务验证。

完整模式保存 `ssot.md`、`tech-spec.md`、`test-spec.md`，轻量模式则用 `scope.md` 记录范围、主干覆盖及补充用例。只有局部简单改动、未触及核心不变量和关键契约且已有测试覆盖，才适合轻量模式。

规格保存在 `.workbench/specs/<task-id>/`，日志与脱敏回执放在 `.workbench/runs/<task-id>/`。对启用假设门槛的任务，主规格须有唯一的“假设与缺失输入”章节，列 `- NONE` 或 `CONFIRMED:` 和 `OPEN:` 条目；任何未解决的 `OPEN:` 都阻断冻结。

1. 完成 SSOT，清零待定问题，向操作者展示承诺与文件路径。
2. 操作者在主会话单行发送 `确认规格 read-model` 或 `confirm spec read-model`，并授权开工。钩子将有效确认及文件摘要记为 `SPEC_CONFIRMED`。
3. 确认前禁止派发技术、测试规格作者。若首冻前编辑 SSOT，需要重新展示及确认；启动流程或写入 `CONFIRMED:` 不能替代人工指令。

可用 `forge ledger spec-status read-model --json` 检查确认和冻结状态，对启用确认门槛的任务，引擎在冻结时比对路径与字节摘要。

## 双盲派生与技术核对

`$feature` 将同一份已确认 SSOT 交给两个独立作者，技术作者设计实现方案，测试作者从承诺派生正反用例。派发使用隔离会话（`fork_turns="none"`），任务书限制各作者的可读材料和文件归属，使他们无法用对方的实现假设解释自己的结果。

独立 `reviewer` 审查两份产物。读模型案例的技术设计可用三项问题检验：

- 多个查询入口是否共用水位与状态推导，避免健康状态和工作流状态各写一份？
- 后台调度、快照物化与 HTTP 响应是否按职责拆分，避免中心函数堆积状态？
- 派生缓存是否尊重账本的权威写入，遵守领域存储与依赖所有权？

实际代码在 `src/ui/read-model/` 分离调度与模型逻辑，并以数据库身份隔离读取范围（`35af0291`）。独立测试从多实例不会互相污染、旧快照继续可读、刷新后收敛等公开结果反查承诺，并覆盖容易漏掉的失败边界。

实施者及质量评审者先查询有效工程规则。配置了技术栈约束的仓还需写明 `Tech Stack Check`，逐条核对 `USE`、`N/A` 或经操作者批准的 `DEVIATE`。

```sh
forge instance show engineering . --json
forge instance show tech_stack . --json
```

## Live Contract First

Live Contract First（真实协议优先）要求外部 CLI、Daemon、OS、数据库或 API 的关键协议先经授权范围内的最小只读运行时探测。源自真实参数、响应结构及退出状态的脱敏证据，在技术和测试规格派生前提供给两位作者。

另一个 Rex 修复可作旁例。提交 `de3d4f42` 修正共享 Codex daemon 下会话与窗格匹配，`9f2bb1bc` 扩充辨别会话及其状态的测试，`6e2387d1` 又把真实协议证据要求补入规格评审。源码和这些测试变化可以印证规则，无法据此得知历史上每次探测的实际输出。

若测试中的 Mock（替身）只返回实现作者假定的会话形状，解析器便可能通过所有断言，却无法处理真实 daemon 的多窗格或未知身份返回。对 Observatory 同理，直接构造快照可以验证展示逻辑，真实服务还需验证 HTTP 响应和数据库读取边界。涉及真实入口的关键缺证应单独报告，编译和 Mock 测试分别说明各自覆盖。

## 冻结和修订

独立评审通过且承诺与风险边界一致后，主会话执行冻结，冻结事件记录规格文件原始字节的 SHA-256。实现和契约用例由独立 `implementer` 负责编写，锁定测试时将完整模式列表交给冻结入口。

```sh
forge ledger freeze read-model
forge ledger freeze read-model --lock-tests 'tests/ui/read-invariants.test.ts'
```

Guard 在工具写入前检查冻结文件和测试路径。账本还核对当前文件及交付候选中的 Git 文件身份，缺失、改名或内容漂移都会影响证据资格；新锁定文件最终须进入候选提交。

若修复超出冻结承诺，先让操作者裁决，再使用 `amend` 登记真实理由及范围，修改后重冻。仅测试夹具或接线的无人值守修复也应如实登记，保留原业务断言和阈值。

```sh
forge ledger amend read-model --scope test_spec --reason "修正夹具加载路径，保留断言和阈值" --repo .
# 完成获准修改后
forge ledger freeze read-model
```

| 修订范围 | 影响 |
| --- | --- |
| `requirement` | 承诺及派生规格，完整任务重获 SSOT 确认 |
| `invariant` | 允许改不变量及锁定用例，完整任务重获 SSOT 确认 |
| `tech_spec` | 技术规格，推进 quality 和 simplify 评审门槛 |
| `test_spec` | 测试规格及测试锁 |
| `addendum` | 只能追加已有增补及更新适用派生规格 |

`amend --repo` 可以重复指定已挂载仓，将评审水位（证据最低有效事件序号）改变限定于目标仓；省略时作用于全任务。非法或未挂载仓使整次修订失败，不产生新事件或解锁。仓选择不改变任务级确认、规格冻结、测试锁和验证门禁。

实现入口见 `src/ledger/spec/spec-confirmation.ts`、`spec-amendment.ts`、`locked-tests.ts`、`review-floors.ts`，以及 `core/.agents/skills/feature/SKILL.md`。
