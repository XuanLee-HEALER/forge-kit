# 交付终点、Runbook 与快轨审批

一个通过验证的提交可能仍在本地，也可能已经进入远端主干，等待部署系统处理。
如果用一个「已完成」标志表达这三种情况，接手者无法判断该继续合并、查询发布结果，还是直接关账。

v0.13.32 分别记录候选证据、动作授权和目标侧回执。[漂移分析与验证预演](verify-and-fixtures.md#验证预演)可辅助选定执行范围，交付仍须核对当前候选符合资格的正式证据。
候选证据回答哪个版本通过了哪些检查，授权限定谁能在什么范围内执行动作，回执保存实际观察到的结果。
任务关账按配置检查对应终点。批准以后外部动作仍可能失败或只完成一部分。

## 终点决定需要什么回执

```mermaid
flowchart TD
    Candidate["固定候选和 repo 挂载"] --> Ready["评审、验证及所需验收项"]
    Ready --> Target["按配置确定交付终点"]
    Target --> PR["托管平台确认合并及目标版本"]
    Target --> Push["读取远端引用并核对候选"]
    Target --> Batch["用移交见证固定批次成员"]
    Target --> Deploy["部署目标报告动作与版本"]
    Batch --> Receipts["汇总实际交付回执"]
    PR --> Receipts
    Push --> Receipts
    Deploy --> Receipts
    Receipts --> Close["核对终点并关账"]
```

实例决定终点和阶段，常规交付指引以 PR 合入 `main` 为缺省流程。
确认交付前，逐 repo 核对挂载分支、候选 SHA、冻结摘要、锁定测试、评审、验证和未关闭的 blocker。常规评审与验证收敛后，按实际仓配置及任务声明判断是否启用一次[独立防护核对](review-model.md#独立交付前防护核对)。启用后须完成清单裁决，修复后的候选须重新取得有效常规证据，才继续交付。
按实例声明收集 `required_evidence`，并核对默认及 `required_profiles` 各命名计划的任务级全量回执。如果验收本身依赖中间环境，可以在获准部署到中间环境后登记实际结果。
验收项的人工豁免只满足对应项，终点仍需适用的回执。仅在合并主干、最终交付或关账前申请 `bw-`。FAT 中间部署验收和仅提未合并 PR 阶段继续采集实际结果。

ship 摘要沿用最近一次 readiness 检查的逐笔递进投影，等待 CI、人工合并或目标回执时也保留该投影。`accepted: true` 表示证明在该次检查中实际填补验证缺口。已有动作确认事件、快轨兑现或降级事件及关账门禁快照追加可选的 `evidence_advancements`，保存当时的来源与目标版本、类别、策略依据、原始回执序号、完整差异、有效性、采信状态和失效原因。关账档案保留收到的证明，旧档案可缺少该字段。外部交付仍由独立的实际动作回执证明。

各 repo 实际采信的验证与必需证据来源随交付门禁快照及关账档案保存。检查 `evidence_sources` 的
子任务 ID、原回执序号与适用的递进或阶段豁免引用，以复核该版本的采信依据。历史快照对应关账时的候选，
当前候选以最新 readiness 为准。

检查 `readiness --json` 的 [Diff 体积建议](review-model.md#连续阻断与体积提示)时，仍按 `ready` 和 `missing` 判定交付门禁。关账前若核心栈、目录结构或对外包边界发生变化，复核 repo card 与实例的 `tech_stack` 记录。
独立于 `forge verify` 的手工终验，包括全量端到端、压测和人工走查，必须使用 `forge ledger record --kind manual --status pass|fail`（语法概览）按实际结果登记。该回执进入 `verify` 归因和未解决失败门禁。禁用 `note` 替代。

`pass|fail` 表示二选一。先将 `TASK` 设为任务 ID，`REPO` 和 `BRANCH` 设为任务已挂载的仓库名和分支，`HEAD` 设为实际验收的完整提交 SHA，`SUMMARY` 设为非空的实际结果摘要。验收通过时执行以下命令。验收失败时将 `--status pass` 改为 `--status fail`，在摘要中记录实际失败项和观测结果。

```sh
forge ledger record "$TASK" --kind manual --status pass --summary "$SUMMARY" \
  --repo "$REPO" --branch "$BRANCH" --sha "$HEAD"
```

### PR 合入主干

创建或更新 PR 后，`forge ledger pr-sync <task-id> --repo <repo> --branch <branch>`
查询托管平台，核对 PR 所属的远端 repo、源分支和候选 SHA。
打开的 PR 可以留下匹配候选的回执，供后续移交使用。
当前工作流的 `pr` 终点进一步要求工具回执注明 `MERGED`、目标分支 `main` 和核验过的目标 OID。

合并后再次同步。常规 `pr-sync` 读取远端 `main`，用本地图或托管平台比较接口证明
获验候选在该主干上可达。固定候选的自动合并路径另查平台合并提交和目标引用。
合并方式可能改变提交身份，执行前要核对所走路径能取得哪种证明。
例如普通路径要求候选提交可达时，直接选用 squash 会使该证明无法成立。

分支清理后仍可尝试同步。此时须显式提供 `--pr`，并且账本记录的 HEAD 要能从本地保存的
origin 源分支或默认分支跟踪引用追溯。找不到可信提交时，先补齐 Git 对象和适用引用。
写入回执前，引擎还会复查挂载 checkout 和候选是否在查询期间发生变化。

**代码路标。** `src/ledger/delivery-plan/pr.ts` 检查平台的 PR 和必需检查，
`src/ledger/delivery/delivery-tools.ts` 核对候选与远端主干，
`src/ledger/readiness/readiness-evidence.ts` 消费终点回执。

### 主干直推

实例授权直推时，`push-sync` 提供给已经执行的推送补记证据的入口。
例如候选已推到远端 `main`，用下列形式指明应查询的目标。

```sh
forge ledger push-sync <task-id> --repo <repo> --branch <branch> --ref main
```

短 ref 名按 `refs/heads/` 解释。省略 `--ref` 时，先查 origin 上的挂载分支。
该分支不存在时，才尝试 origin 公布的默认分支，没有可用默认分支则用 `main`。
指定 ref 查不到时会报错。需要明确证明已到主干时，应传入主干 ref。

同步查询 origin 实际公布的 OID。若目标比候选更新，用本地提交图证明候选是目标的祖先。
目标对象缺失、远端无法读取、候选不可达，或挂载、候选和 origin 读取地址在记录前发生变化，都会使本次同步失败。
通过时保存 `remote_ref`、`remote_oid`、`pushed_head`，连同 repo、分支、提交和工具来源共同使用。
实例和任务都选择无额外交付阶段的 `push` 时，readiness 可以识别这类终点证据。
工具生成的推送回执也有独立来源分类，配置的同名验收项仍按自身规则取证。

精确快轨的直推路径会执行获批更新。它固定 origin 读写目标、目标分支、远端起点和候选，
先证明严格快进，再做普通 Git 推送并独立读取远端。只有 Git 确认实际执行了该次快进、
且观察到的远端 OID 等于候选，动作才确认。远端抢先前进或 Git 拒绝时，保留原回执并核对现场。
快轨的动作回执保存旧、新 SHA，和 `push-sync` 的包含性证明各自对应上述入口。

**代码路标。** `src/ledger/delivery/push-sync.ts` 核对远端并登记工具回执，
`src/ledger/readiness/push-receipt.ts` 核对回执字段，
`src/ship/conditional-merge.ts` 执行并确认严格快进。

### 多任务移交与发布批次

功能 thread 逐 repo 同步 PR，完成候选的评审、验证及分诊后执行 `forge ledger handoff <task-id>`。
移交把任务置为 `HANDED_OFF`，固定每个 repo PR、分支、目标分支和已验 HEAD，
并生成要附入 PR 的 `Forge-Task`、`Verified-Head` 和 `Ledger-Tip` 三行见证。
如需继续改实现，先 `resume`，重新复验和移交。旧移交关联的活跃批次会失效。

发布 thread 可用 `forge ledger release create --from-handoffs --title <title>` 建批，也可显式指定任务。
批次从 `DRAFT` 开始，`release verify` 读取实时 PR，核对成员仍是同一份移交、见证与 HEAD 仍一致。
检查通过后为 `VERIFIED`，再用 `release runbook` 登记确定动作。人工批准后进入 `APPROVED`。
同一份移交见证只能进入一个活跃批次。

批次保留 `human_merges` 字段，列出待合并的 PR。批准后，主会话可按 `merge_instructions`
逐项核对 PR 身份、源分支、目标分支、固定 HEAD 和必需 CI，再执行下文的合并命令。
批次绑定目标分支名，未固定 `base_oid`，执行时要核对目标分支的当前状态。
合并后刷新适用的 origin 跟踪引用，再运行 `release verify` 核验。
候选或见证漂移时，应按批次报告处理，需改候选则退回功能 thread。
批次声明的生产执行动作还须按登记内容取得回执。
确认所需回执、各 PR 合并结果以及适用的目标侧观察后，`release complete` 完成批次并关成员任务。

关账、移交和批次完成先提交账本状态，再尝试发布审计归档。相关回合缺少真实结束记录时，
摘要保持 `partial`。回合结束后，后续成本或会话读取及关联主会话 Hook 可自动封口，
也可用 `forge ledger archive <task-id>` 重做归档。归档结果独立于终态操作的回执。
外部更新逐项发生，期间任何一项受阻都可能留下部分合并结果。

**代码路标。** `src/ledger/delivery/handoff.ts` 固定移交快照，
`src/ledger/release-checks/release-inspection.ts` 检查见证、漂移与执行回执，
`src/ledger/delivery/release.ts` 管理发布批次和关账。

### 实例声明的 CI/CD 阶段

要证明部署完成，实例可以给交付阶段登记写入动作和独立的只读观察动作。
项目也可以由合并事件触发部署，此时先核实合并，再到部署目标查询相应版本。
PR 的必需 CI 属于合并条件，部署观察属于目标结果，两处都要使用固定候选。

实例声明动作的工作目录、参数和影响部署的固定输入。运行前检查动作和输入摘要。
执行与观察程序得到同一个 `FORGE_ACTION_ID`、`FORGE_ENDPOINT`、
`FORGE_ACTIVE_STAGE` 和 `FORGE_APPROVED_HEADS`。
观察器从目标查询实际作业，返回状态、动作 ID、终点和按 repo 排列的版本。
只有 `completed` 且标识、终点和全部版本吻合，才确认该阶段。

快轨先观察。若为 `absent`，写入提交意图后执行一次提交。
若为 `pending`，可在原会话用同一授权再次查询。
提交后仍为 `absent`，或观察失败、超时、返回版本不同，保留提交意图并交给人工核实。
单看部署命令的退出码无法确定目标是否已经接受或完成作业。

批次的 `release observe` 读取 runbook 所列的观察动作。
观察器失败、状态未知或返回的动作和版本不符，可能使先前的通过回执失效。
批次要等同一动作和版本再次确认完成，才能继续关账。
普通 `prod` 任务也可按实例规则，在查到实际上线结果后登记 `prod/pass`。
命名终点的阶段回执则由工具根据实际观察生成。

**代码路标。** `src/ledger/delivery/stage-observation.ts` 校验阶段输入和观察输出，
`src/ship/ship-execute.ts` 协调执行与查询，`src/ledger/delivery/release.ts` 写入批次观察回执。

## Runbook 把人工同意绑定到动作清单

`forge ledger runbook create` 先登记动作并计算摘要，生成 `PENDING` 发版单。
普通发版单可以关联多项任务。展示给操作者的范围应包含 repo、远端、资源、候选、
内容摘要和时效。已有任务关联的适用动作会经过 readiness 与必需 CI 检查。

分波用 `forge ledger runbook create --task <id> --repo <repo> --repo <repo> --title <text> <actions>`。
显式声明分波仓库的单对应一个 OPEN 任务，重复声明取所选挂载仓的并集。PR、固定 Tag 和 after-merge Tag 都须属于本波。
共享 SQL 和 Kubernetes 命令沿用声明范围，所有声明仓都须就绪。省略 `--repo` 时，共享操作检查全部挂载仓。
审批绑定本波仓库范围、checkout 分支、HEAD 和登记动作。每波独立批准并完成，保留各波回执。
全部波次完成并满足原关账门禁后 close。handoff 仍按整项任务移交。

禁止使用 `request_user_input` 或 `request_user_input_async` 收集 Forge 审批短语。发版单和快轨都要求操作者在主会话聊天框发送单行纯文本。
操作者在主会话单独发一行 `批准 <rb-id>` 或 `approve <rb-id>`。
同类单号可在一行用空格、英文逗号或中文逗号分隔，逐单处理并返回结果。
`UserPromptSubmit` Hook 忽略子代理输入，按整句解析，并复核动作摘要和适用绑定。
附加说明、在消息里引用批准短语、认错单号，都可能使批准无效。

批准后状态为 `APPROVED`，记录批准会话和到期时间。普通提示批准的有效期为 30 分钟，
批准函数将指定时长限制在 5 至 120 分钟。
Guard 对受控动作读取当前会话的未过期授权，并核对命中的资源和内容。
过期会使授权失效，普通 runbook 的状态枚举仍是 `PENDING`、`APPROVED`、`COMPLETED` 和 `REVOKED`。
绑定精确快轨的 runbook 必须由快轨兑现。普通发版单完成适用动作并取得结果后执行
`forge ledger runbook complete <rb-id>`，各任务仍需各自补齐终点交付回执。

普通发版单批准后，Hook 给出操作指引，合并由获批主会话执行。
对关联任务并绑定版本的 PR，先复核授权范围与时效、PR 地址、源分支、目标分支、
目标分支当前提交与 `base_oid` 是否一致、固定 HEAD 和必需检查。核对通过即可执行
`gh pr merge <pr> --merge --match-head-commit <head>`，保留获批 HEAD 在目标分支上的可达性。
仅登记仓库和编号的项没有获批的固定 SHA，不能据此执行上述固定版本合并。

命令约束 HEAD，目标分支仍可能在核对后前移。发现漂移时停止。线上观测优先使用 `gh run watch --exit-status`、`kubectl rollout status --timeout=<时限>` 等带结束条件的阻塞命令。禁止用高频 `sleep` 或 `write_stdin` 短轮询。
提交后读取平台合并结果和远端目标引用。平台拒绝或命令失败时也先查询结果，
未确认成功再交由操作者处理。已合并的 PR 直接核验，避免重复提交。

后置标签以登记 PR、远端 `main` 和合并后的核验结果约束实际标签提交。
登记形式为 `--tag <repo>:<tag>:after-merge`。创建本地标签前先核对合并结果与远端主干，
在获批会话独立推送该标签，再检查远端标签实际指向。
Guard 对这类标签检查 runbook 的摘要、会话、时效和目标，并用 `proveTagRange` 核对标签范围。
读账失败或范围证明不足时停止推送。

**代码路标。** `src/ledger/delivery/runbook.ts` 管理发版单，
`src/ledger/delivery/runbook-ordinary.ts` 钉住普通发版动作，
`src/hooks/runbook-prompt.ts` 识别批准，`src/guard/runbook-state.ts` 读取适用授权。

## 快轨保留逐步执行的现场

```mermaid
flowchart TD
    Pending["登记快轨 PENDING"] --> Active["主会话整句批准 ACTIVE"]
    Active --> Check["复查范围、版本、时效和 CI"]
    Check --> Claim["记录当前动作已认领"]
    Claim --> Observe["读取目标或执行获批动作"]
    Observe --> Confirmed["写入目标侧确认"]
    Confirmed --> Check
    Confirmed --> Done["全部确认后 REDEEMED"]
    Observe --> Wait["目标待完成则继续观察"]
    Wait --> Check
    Check --> Stop["漂移或过期后保留回执"]
    Observe --> Stop
    Active --> Revoked["原会话可撤销 REVOKED"]
```

实例启用快轨后，可以在规格冻结时用
`forge ledger fast-track prepare <task-id> --to <endpoint> --paths <globs>`
登记范围。授权绑定冻结轮、规格摘要、repo 和基线、允许路径、策略上限、时效以及交付阶段。
到执行时才在批准边界内解析候选和具体资源。直推须使用精确 runbook，后期有精确动作时可传 `--runbook <rb-id>` 绑定。

操作者在主会话单独发 `快轨批准 <ft-id>`，授权由 `PENDING` 进入 `ACTIVE`。
绑定的精确 runbook 若还在待批准状态，可以随快轨一起批准。已经批准的则须来自同一会话且尚未过期。
快轨时长不能超过策略的 `default_ttl_minutes`。已绑定 runbook 若更早到期，沿用更早的时间。
在获批会话用 `forge ship evaluate --envelope <ft-id>` 检查计划，
再用 `forge ship run --envelope <ft-id>` 执行。
前置范围授权覆盖的工作分支推送、PR 创建及平台合并也各有写前检查。
精确计划和准备锚点均具备节点授权时，执行器复核目标分支、固定 base 和 HEAD、
预期合并树、可合并状态及必需 CI，按上述命令提交合并。预览不会提交合并。
旧信封缺少精确绑定时须重新登记。已有精确计划但缺少节点授权时，不能自动提交合并，
可重新取得授权，已合并的 PR 仍可核验远端结果。

执行器核对目标引用是否包含合并提交、远端树是否符合预期、父提交是否依次为固定 base 和 HEAD，
并复查必需 CI。若平台报告快进到获批 HEAD，则检查该提交的树和 base 的祖先关系。
证明不足时保留已确认项，停止依赖动作。

快轨将所有 `kind: sql` 动作按生产库写权限管理。`forbid_db_rw: true` 在登记和执行预检时
拒绝所有这类动作，即使待执行文件里只有 `SELECT` 语句。
文件路径禁区由 `forbidden_paths` 指定。禁区外的 `.fixture.sql` 与其他文件一样接受授权范围、
变更规模等检查。若生产迁移另行显式审批，实例可按部署方式调整 `**/migrations/**`。

执行器按动作序号和摘要记录 `claimed` 与 `confirmed`。
每步复核策略、候选、评审、验证、必需 CI 及外部状态。
重试时已确认的同一动作可以复用。未确认的动作要查询具体目标。
已认领的合并请求若仍显示 PR 打开，交由操作者核实原请求，重跑不会再次提交。
认领后的直推若结果不明则需人工核对远端。
全部回执齐备并复查计划后，快轨进入 `REDEEMED`，对应 runbook 进入 `COMPLETED`。

越界或漂移可使授权转入 `DEGRADED`，过期转入 `EXPIRED`。
获批会话可单独发 `快轨撤销 <ft-id>`，将授权置为 `REVOKED`。
撤销也可能碰上已经提交的动作。中断后以逐项回执定位需要查询的目标，
读取远端结果，再按实际范围重新登记和批准。已入账的结果仍可追溯。

**代码路标。** `src/ledger/delivery/fast-track.ts` 固定授权范围和状态，
`src/ship/ship-preflight.ts`、`src/ship/ship-plan.ts` 和 `src/ship/forge-ship.ts` 核对并兑现，
`core/.agents/skills/ship/SKILL.md` 描述工作 thread 和操作者的交接。
