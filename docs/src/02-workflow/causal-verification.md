# 8. 因果验证与隔离执行

界面编译通过无法证明数据库互不串扰或刷新期间 HTTP 服务可用。读模型提交 `c7389b9f`、`bb8c2d2d` 增加 SQLite 探针、异步调度及服务行为的契约测试。

因果充分性要求覆盖候选变化影响的结果，且执行输入及历史证据有效。用 `$verify` 固定候选、准备环境、选阶段并保存原始结果。以下为现行验证方式，案例提交仅证明测试代码新增。

## 从项目动作组织验证阶段

验证动作声明 `purpose`、`cwd`、`argv` 和 `inputs`，阶段引用动作，验证策略选择有效阶段列表。阶段依赖形成 DAG（Directed Acyclic Graph，有向无环图），依赖必须先于消费阶段出现在配置列表中，未知引用、自引用和环都拒绝。

例如将项目动作拆为编译、接口测试及界面测试，后两者均声明 `depends_on: [build]`。完整验证按声明顺序执行，条件未选中的依赖也满足启动条件；显式活动阶段定向验证才选择依赖闭包。

```mermaid
flowchart TD
    B["编译"] --> A["接口测试"]
    B --> U["界面测试"]
    A --> R["完整回执"]
    U --> R
```

阶段筛选使用任务基线和当前候选的规范差异清单，包含新增、修改、删除及重命名两端。每个路径按 `when_globs` 和 `exclude_globs` 判断，存在一个符合包含且未被排除的路径即可选择阶段。

无过滤条件的阶段默认选中，声明或可推导的动作输入、隔离准备输入变化也能使过滤未命中的阶段入选。因果影响沿 `depends_on` 传播，无条件选中本身不传播。声明 `always` 的选中阶段每次完整验证须实跑，仍受依赖失败及 `fail_fast` 约束。

直接依赖未选中、成功、合法继承或有效豁免均允许下游启动；未豁免失败或受阻的直接依赖阻断选中下游，未选中的阶段不转传阻塞。未选中阶段记 `no_matching_changes`。完整验证默认继续串行执行其他阶段，任一未豁免失败使整轮失败，超时等非正常终止不可豁免。`fail_fast` 默认 `false`，仓级显式 `false` 可覆盖全局 `true`；设为 `true` 时首个未豁免失败即停止。

## 先预演，再跑固定候选

实例可用 `profiles`（命名验证计划）指定额外阶段、执行环境、准备及策略，任务配置 `required_profiles` 时逐个取得任务级完整证明。普通阶段列表须覆盖适用的真实入口门禁。

```sh
forge verify --task read-model --repo . --mode all --plan --json
forge verify --task read-model --repo . --mode all --isolated
```

`--plan` 根据冻结、有效配置、阶段依赖、静态输入、夹具与历史证据，给出 run、skip、reuse 或 blocked_preflight，报告超时及阻因。预演不创建检出、不取得执行租约、不执行准备或测试，也不写通过回执；实跑须重新确认当前候选及输入。

历史测试 `tests/verify/verify-plan.test.ts` 用 A/B/C 阶段和旧回执，比对改动后预演及账本、目录的前后快照。一次记录中 JSON 预演耗时 477 毫秒、文本 500 毫秒，均低于 1000 毫秒测试上限。这些耗时仅适用于当时的夹具和环境。

## 隔离执行

默认 worktree 复用干净任务 checkout，跳过 prepare；isolated 新建临时 Git 库，从本地对象库浅取精确候选 SHA，分离检出并使用临时 HOME。配置基线时也浅取基线 SHA，供测试读旧提交树；与候选相同则复用，子模块按候选 gitlink 递归准备。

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

阶段定向验证供签收，任务级完整验证及必需命名计划供关账。手工终验按实际结果登记，状态 `pass|fail` 二选一；填写实际分支、候选完整 SHA 与非空摘要，失败时将下例状态改为 `fail` 并详述失败项和观测结果。

```sh
forge ledger record read-model --kind manual --status pass --summary "$SUMMARY" \
  --repo . --branch "$BRANCH" --sha "$HEAD"
```

该回执进入验证归因及未解决失败门禁。手工通过或失败均须用 record，不能用 note 代替。

## 共享验证脚手架与漂移

外部或端到端脚本先查共享入口 `forge instance show harnesses <repo> --json`。实例可登记 harness（共享脚手架），健康诊断由 doctor 推导；编写远端或浏览器脚本前须真机探测路由、DOM、API，并核对冻结门禁实跑与取证，无法运行则标缺口。

重型准备使用稳定输入与见证，脚手架分 setup（建夹具与 lease 清单）、stage（分段执行、独立回执）、teardown（统一回收核验），复用共享底座。禁止失败即全销毁的单体脚本，区分业务断言失败与脚手架异常；后者含超时、选择器和约束错误，连续三次立即停机诊断。准备失败先查中间产物及状态，禁止无界重建。

单文件且复用底座的薄脚本不超过 300 行免架构预审，仍须探针和熔断。其他自研脚手架（含超过 300 行或多文件新框架）运行真实远端前须过一轮单角色轻量架构评审，核查底座复用、三段解耦、`forge git drift` 容忍、幂等清理、脱敏及上移为实例底座的必要性。

共享目标变化时，用三路归责区分己方、外部与交叠变更。分叉集成还可指定 `--mode integrate`。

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
