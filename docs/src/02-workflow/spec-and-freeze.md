# 5. 规格对齐、独立派生与冻结

订单查询增加状态筛选时，页面默认展示什么，清空筛选后如何恢复，选择状态是否会改变原有的访问范围？这些决定影响页面和服务的行为，开发前需要让操作者、实现者和测试者对同一份承诺达成一致。

## 先确认承诺

以 `$grill` 对齐目标和边界，形成 SSOT（Single Source of Truth，单一承诺来源）。本例若涉及查询接口与权限边界，采用完整模式。承诺明确默认显示全部可见订单、选择待发货只显示可见的待发货订单、清空恢复全部可见订单，并约定现有权限始终有效。

完整模式使用 `ssot.md`、`tech-spec.md`、`test-spec.md`，轻量模式用 `scope.md` 记录范围、主干覆盖与补充用例。局部简单改动须避开核心不变量及关键契约，且已有测试覆盖，才适合轻量模式。

规格保存在 `.workbench/specs/<task-id>/`，日志与脱敏回执放在 `.workbench/runs/<task-id>/`。对启用假设门槛的任务，主规格须有唯一的“假设与缺失输入”章节，列 `- NONE` 或 `CONFIRMED:` 和 `OPEN:` 条目；任何未解决的 `OPEN:` 都阻断冻结。

1. 完成 SSOT，清零待定问题，向操作者展示承诺与文件路径。
2. 操作者在主会话单行发送 `确认规格 order-filter` 或 `confirm spec order-filter`，并授权开工。钩子将有效确认及文件摘要记为 `SPEC_CONFIRMED`。
3. 确认前禁止派发技术、测试规格作者。若首冻前编辑 SSOT，需要重新展示及确认；启动流程或写入 `CONFIRMED:` 不能替代人工指令。

可用 `forge ledger spec-status order-filter` 检查确认和冻结状态。对启用确认门槛的任务，引擎在冻结时比对路径与字节摘要。

## 双盲派生与技术核对

`$feature` 将同一份已确认 SSOT 交给两个独立作者，技术作者设计方案，测试作者派生正反用例。隔离会话（`fork_turns="none"`）及任务书限制可读材料和文件归属，避免双方依赖对方假设。

独立 `reviewer` 审查两份产物。订单筛选的技术设计可以从三个问题核对实现是否尊重既有边界。

- 默认查询、状态筛选及清空后的查询是否共用既有订单权限和查询逻辑？
- 页面状态、接口入参和查询条件是否按各自职责组织，避免中心函数堆积特殊分支？
- 新增筛选条件是否尊重订单数据所有权、业务不变量和模块依赖方向？

独立测试作者从操作结果派生用例，既覆盖筛选和恢复，也验证不可见订单始终不会出现。技术与测试规格在同一承诺上相互校验，能让评审发现两份独立方案的理解差异。

实施者及质量评审者先查询有效工程规则。配置了技术栈约束的仓还需写明 `Tech Stack Check`，逐条核对 `USE`、`N/A` 或经操作者批准的 `DEVIATE`。

```sh
forge instance show engineering . --json
forge instance show tech_stack . --json
```

## Live Contract First

Live Contract First（真实协议优先）要求外部 CLI、Daemon、OS、数据库或 API 的关键协议先经授权范围内的最小只读运行时探测。规格派生前把真实参数、响应结构及退出状态的脱敏证据交给两位作者。

例如新增筛选时若需要依赖现有订单接口，应先在获准环境探测其支持的参数、返回结构和错误行为。Mock（替身）只能验证作者给出的假设，真实接口可能有不同的分页、状态枚举或权限边界。规格须区分编译、Mock 和真实入口的覆盖，关键协议证据缺失时按 incomplete 处理。

## 冻结和修订

独立评审通过且承诺、风险边界一致后，主会话冻结并记录规格原始字节的 SHA-256。两个独立的 `implementer` 分别依据技术规格和测试规格编写实现及契约用例，各自接收同一 SSOT。契约测试落盘后，冻结入口接收完整测试锁模式列表。

```sh
forge ledger freeze order-filter
forge ledger freeze order-filter --lock-tests 'tests/orders/filter.test.ts'
```

Guard 在工具写入前检查冻结文件和测试路径。账本核对当前与交付候选的 Git 文件身份。缺失、改名或内容漂移影响证据资格，新锁定文件须进入候选提交。

若修复超出冻结承诺，先让操作者裁决，再使用 `amend` 登记真实理由及范围，修改后重冻。仅测试夹具或接线的无人值守修复也应如实登记，保留原业务断言和阈值。

```sh
forge ledger amend order-filter --scope test_spec --reason "修正夹具加载路径，保留断言和阈值" --repo .
# 完成获准修改后
forge ledger freeze order-filter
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
