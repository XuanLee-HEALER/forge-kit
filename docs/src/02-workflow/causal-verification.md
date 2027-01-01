# 8. 因果验证与隔离执行

读模型改造同时涉及 SQLite 探针、异步调度和 HTTP 服务。一个只检查界面编译的阶段即使成功，也无法证明数据库之间互不串扰或刷新窗口内服务可用。提交 `c7389b9f`、`bb8c2d2d` 新增的契约测试覆盖了不同层的真实行为。

因果充分性指验证范围需要覆盖候选变化能够影响的结果，并且所依赖的执行输入和历史证据仍然有效。使用 `$verify` 固定候选、准备环境、选择阶段及保存原始结果；以下是当前验证方式，Git 提交只能证明该案例新增了测试。

## 从项目动作组织验证阶段

验证动作声明 `purpose`、`cwd`、`argv` 和 `inputs`，阶段引用动作，验证策略选择有效阶段列表。阶段依赖形成 DAG（Directed Acyclic Graph，有向无环图），依赖必须先于消费阶段出现在配置列表中，未知引用、自引用和环都拒绝。

例如配置可按编译、接口测试和界面测试拆开已有项目动作。若接口和界面测试共同依赖编译成功，分别声明 `depends_on: [build]`；缺少可靠构建证据时两者应受阻。

```mermaid
flowchart TD
    B["编译"] --> A["接口测试"]
    B --> U["界面测试"]
    A --> R["完整回执"]
    U --> R
```

阶段筛选使用任务基线和当前候选的规范差异清单，包含新增、修改、删除及重命名两端。每个路径按 `when_globs` 和 `exclude_globs` 判断，存在一个符合包含且未被排除的路径即可选择阶段。

无过滤条件的阶段默认选中；声明或可推导的动作输入变化、隔离准备输入变化可使阶段即使过滤未命中也被选中。因果影响沿 depends_on 传播，无条件选中本身不产生传播。声明 always 的选中阶段每次完整验证都必须实跑，并受依赖失败及 `fail_fast` 约束。

完整验证默认继续串行运行其他可执行阶段，任一未豁免失败使整轮失败。`fail_fast` 默认 `false`，仓级显式 `false` 可覆盖全局 `true`；设为 true 时遇首个未豁免失败停止。依赖失败的选中阶段不启动，条件未选中的阶段记为 `no_matching_changes`。

## 先预演，再跑固定候选

实例定义 `profiles`（命名验证计划），可指定额外阶段、执行环境、准备及策略，任务若配置 `required_profiles` 则逐个取得所要求的任务级全量证明。普通阶段列表应覆盖适用的真实入口验证门禁。

```sh
forge verify --task read-model --repo . --mode all --plan --json
forge verify --task read-model --repo . --mode all --isolated
```

`--plan` 根据冻结、有效配置、阶段依赖、静态输入、夹具与历史证据，给出 run、skip、reuse 或 blocked_preflight，报告超时及阻因。预演不创建检出、不取得执行租约、不执行准备或测试，也不写通过回执；实跑须重新确认当前候选及输入。

历史测试 `tests/verify/verify-plan.test.ts` 使用 A/B/C 阶段和一份旧回执，在改动后比较预演及账本和目录前后快照。该测试的一次历史记录中 JSON 预演耗时 477 毫秒、文本预演 500 毫秒，均满足测试的 1000 毫秒上限。该数字限定于历史夹具和执行环境，尚未建立当前候选或任意规模工作台的时延保证。

## 隔离执行

缺省环境 worktree 复用干净任务 checkout，跳过 prepare；isolated 新建临时 Git 库，从本地对象库浅取精确候选 SHA，分离检出并使用临时 HOME。配置了基线的场景同时浅取基线 SHA，供测试读取旧提交树；候选和基线相同则复用，子模块按候选 gitlink 递归准备。

候选必须干净且匹配任务挂载、规格和锁定测试。预检在重型准备前核对声明 inputs 及必需夹具；隔离准备逐个运行已声明动作，检查 HEAD、已跟踪文件、子模块及固定输入。

执行阶段获得 `FORGE_VERIFY_BASE_SHA`、`FORGE_VERIFY_CHANGED_FILES_FILE` 等上下文，实际清单和文件身份在启动及发布时复查。隔离运行仍以调用者权限访问文件及网络，结束时释放租约并清理临时目录。

## 跨提交复用及失效

读模型的文档或展示变动可以不影响某些独立测试，但必须由阶段真实输入和有限路径过滤证明。完整回执按候选、策略摘要 `policy_sha256`、执行环境及原始通过证据查找；整批复用仅限同 SHA 及有效冻结轮。

跨提交继承只考虑可追溯的真实零退出、无终止的原始阶段实跑。阶段自身及传递依赖须具有有限路径过滤，差异不能影响它们的命令、动作输入、准备输入或有效路径；还须核对相同基线、策略和执行见证、夹具及环境。较新真实失败会截断相应旧通过记录，跨冻结继承只在同 HEAD 且符合完整一致证明时允许。

| 判断 | 原因示例（non_inherited_reason） |
| --- | --- |
| 强制实跑 | `no_reuse_flag`、`always_stage` |
| 证据缺失 | `no_prior_receipt`、`no_prior_receipt_in_freeze` |
| 依赖或输入变化 | `dependency_reexecuted`、`affected_paths_changed` |
| 无法证明跨提交范围 | `unconditional_cross_commit` |
| 策略、执行或历史不符 | `policy_or_execution_changed`、`prior_stage_not_passed`、`history_or_scope_ineligible` |

实际启动的阶段在结果中附 `non_inherited_reason`，预演决定实跑时给出相同原因。通过 `meta.selected_stages`、`skipped_stages`、`blocked_stages` 及 `meta.stages` 分别核对选择、跳过、受阻和结果，继承阶段沿 `reused_from_seq` 与 `reused_from_sha` 追溯原始实跑。实跑报告保留退出码和脱敏日志，整批复用保留原 receipt_seq，读取的本轮耗时可以是零。

阶段定向验证用于签收，最终以任务级完整验证及所需命名计划为关账门槛。手工终验需要按实际结果登记 `forge ledger record --kind manual --status pass|fail`（状态二选一），并提供实际仓、分支、SHA 和摘要。

## 共享验证脚手架与漂移

重型准备与共享验收环境应使用稳定输入及见证，将脚手架（测试环境的 setup、stage、teardown）三段解耦。实例可以登记共享 harness 和健康检查，准备失败先查中间产物和状态，禁止无界重复重建。

共享目标发生变化时，通过三路归责区分己方变更、外部变更及交叠；分叉集成还可指定 `--mode integrate`。

```sh
forge git drift --ours "$HEAD" --target "$TARGET" --base "$BASE" --json
```

benign_drift 保留仍具资格的证据，overlap_needs_scoping 仅对 overlap_files 定界并落账，conflict_reverify 保守重验 affected_stages 涉及范围。not_ancestor 或命令失败不能直接放行；出现影响不清、重型准备失败或选测异常扩大时，先停下定位各自原因。

## 测试环境清理

- 直接创建且持有主键或句柄的顶层资源、进程，必须经公开接口或持有的主键、句柄精确回收并核实清零。异步派生且无公开删除入口的副产物，在确认独占隔离、不污染共享状态且不阻碍后续测试后，记录为非阻塞已知派生残余。
- 事前使用独占租约或唯一前缀；禁止为单次验收绕过业务层临时建设全库或全存储反向引用扫描。
- 清理投入不得超过验收本身，有限尝试未果停止追加工程。直接资源未清零、污染共享状态、阻塞后续测试或隔离未确认时，汇总交操作者裁决，直接资源不得改列派生残余。

日志、报告、回执放 `.workbench/runs/<task-id>/`，完整检出和重型编译目录放临时检出，重型依赖与共享夹具按原有所有权管理。终态后使用 `forge ledger prune --heavy-runs --task read-model` 预览，核对引用和可删除范围后再应用。

实现入口见 `src/verify/wb-verify.ts`、`verification-plan.ts`、`isolation/verification-checkout.ts`、`src/ledger/domain-queries/incremental-evidence.ts` 及 `core/.agents/skills/verify/SKILL.md`。
