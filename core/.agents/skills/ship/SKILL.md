---
name: ship
description: 将已验证的版本交付到授权终点，核验回执并关账；支持 PR 移交、批次和精确预授权快轨。
---

# 交付与归档

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

Forge 审批短语仅由操作者在有权主会话单独发送一行，或由 Rex 的 Forge: Approve Pending… 面板经操作者明确确认后提交该单行；均须核对既有 UserPromptSubmit 人工见证与账本结果。禁用 `forge ask`、`request_user_input` 或 `request_user_input_async` 收集这些短语。发起基线豁免审批前，确认所有改动已提交，工作树干净。

普通问题和裁决在 Rex 且 `forge rex status --json` 显示 `ask_attemptable: true` 时优先使用同步 `forge ask --json`（参数见 `forge ask --help`），只采用 `answered` 的完整答案。`ask_available: true` 表示客户端能力已证实，Guard 才会强制分流。非 Rex 或原生能力不可用时优先用 `request_user_input` 或 `request_user_input_async`，或单独简短提问并立即结束本轮。取消或超时须尊重操作者意图，禁止代选。

**输入**为任务、冻结规格、各挂载仓与分支、待交付 SHA、实际验证和审查证据、实例终点及授权。用 `forge instance list --json` 确定阶段，用 `forge ledger status` 核对任务；缺省交付终点为 PR 合入 main。

多步常规 Git/PR 操作、lint 和格式修复循环、收尾清理以及实例声明的确定性运维或通知 SOP 打包派给 `executor`。广度只读检索和日志整理交给 `scanner`，实现与测试分别交给独立的 `implementer`，单条轻量命令、主会话审批和绑定执行由主控负责。

合并主干、最终交付或关账前核验 readiness，只在这些阶段申请 `bw-`。FAT 中间部署验收和仅提未合并 PR 阶段按实例授权继续采集 required_evidence 等实际结果。

交付前按 review 的两阶段防护门控检查各目标仓生效 `forge instance show security <repo> --json` 和 SSOT 实质防护声明。仅 pre_delivery 或实质 `## Security Boundary` 声明启用；none/未配置且无实质声明直接跳过，空标题、说明和示例不计声明。启用但无具体目标先对齐。在常规评审及验证收敛、候选稳定后，按 review 的独立防护核对与工作台根 `.agents/skills/review/references/security-rubric.md` 仅运行一次（如 feature 已完成该门控，直接核对原回执和裁决）。任务书含准确 base/head、完整模式冻结 ssot.md、tech-spec.md、test-spec.md 或轻量模式冻结 scope.md 与生效实例安全边界，以及候选已有验证证据。核对报告绑定的实际候选、SEC-01 起编号清单或无事项记录，各项操作者裁决均由 `forge ledger decide <task-id> --key security:<编号> --summary "<选择、理由、报告指向>"` 如实登记。尚未明确选择的项待决；修复后的候选需有新的有效常规评审和验证证据。独立核对不登记常规 blocked、不参与开发熔断、无需逐项 rw-，不能替代常规评审或解其阻断。缺裁决或失效常规证据时停止交付。

## 子任务与父会话接收

子任务按 `$subtask` 在独立短分支交付到获准的子任务终点，独立关账后移交父会话。

子任务仅负责初始分叉点 P0（base_sha）至 C_end 的开发、评审、验证、可选中间环境验收和关账，中间环境验收沿用 `$subtask` 的授权条件。禁止子任务同步或合入 P0 后父分支更新，禁止子任务合回父分支。父任务独占合并、冲突解决、语义适配、合并边复核和集成验证，完成后执行 ledger absorb。

1. 父会话用 `forge ledger memory <parent-id>`、`forge ledger readiness <parent-id>` 或 `forge ledger list --json` 确认待处置的已关闭子任务及剩余范围。父任务为 HANDED_OFF 时先执行 `forge ledger resume <parent-id>`，由有权的 OPEN 父会话处置。
2. 父任务已挂载的仓先把子任务提交合入对应父分支。冲突解决提交单独做增量评审。父任务尚未挂载的仓由吸收操作直接接收已关闭的子分支，沿用该分支。
3. 父任务完成合并边复核及集成验证后，执行 `forge ledger absorb <parent-id> --child <child-id>`，可重复传 `--repo <repo>` 分批接收。放弃剩余范围时执行 `forge ledger absorb <parent-id> --child <child-id> --discard --reason "<实际理由>"`，保留 Git 历史。强制关闭的子任务沿用现有处置限制。
4. 检查吸收回执及父任务 readiness，核对各 repo 实际采用的子任务验证与必需证据来源。按证据缺口补齐评审或验证等缺项，再核对父任务 readiness。父任务按自己的终点取得交付回执。

## 单任务

1. 确认冻结摘要、锁定测试和干净工作树；核对角色水位有效的独立评审覆盖及当前冻结周期与目标 SHA 的验证证据。用 `forge ledger readiness <task-id> --json` 核对各仓的 `required_evidence`、实测结果、逐笔递进及适用人工豁免。递进证明须核对来源 SHA、目标 SHA、原始回执、差异和实际采信。`advance` 的成功写入回执标为 `valid: true`、`accepted: false`，readiness 在有效证明实际填补缺口时才标为 `accepted: true`。缺项按提示登记实际结果，到适用阶段再申请证据豁免，由操作者在主会话单独发送 `批准 <bw-id>`。当前范围仍有未处置的 blocked、error、incomplete 的已执行角色或未关闭 blocker 时暂停。历史结果保持原始归属。
2. 按实例阶段创建或更新 PR：默认创建正式 PR（Ready for review），除非操作者明确要求，不得擅自使用 `--draft` 降级（在 PR 中说明已复现的基线失败，在合并前按基线豁免流程处理）。通过 `forge ledger pr-sync <task-id> --repo <repo> --branch <branch>` 核对远端 HEAD，将 `forge ledger tip <task-id>` 的见证附入 PR。外部意见用 pr-triage。检查目标分支、固定 HEAD 及必需 CI。
3. 采用精确动作批准时，先用 `forge ledger runbook create` 登记动作。普通发版单可重复传 `--task <id>` 关联多个任务。需在合并后确定标签目标时，登记同仓目标为 main 的 PR 和 `--tag <repo>:<tag>:after-merge`。即使实例未启用快轨，也可按普通批准与回执流程完成。向用户展示仓、远端、资源、版本、内容摘要和适用时效。主会话单独发送 `批准 <rb-id>` 或 `approve <rb-id>` 后方可兑现。获批主会话用 `forge ledger runbook show <rb-id>` 核对批准状态、会话、期限和登记动作。按绑定核对规范 PR URL、源分支、目标分支、固定 HEAD、实时 base OID 和必需检查。核对通过后用 `gh pr merge <pr> --merge --match-head-commit <head>` 合并。已合并的项直接核验远端结果。仅登记仓库和编号的历史项由操作者核对当前 HEAD、目标分支及必需检查，该登记项没有绑定提交 SHA。授权失效、漂移、检查未通过或证据不足时暂停相关项。平台拒绝或命令异常时先核实远端，无法确认成功再请操作者处理。刷新目标引用，核验登记 PR 的合并结果及获批 HEAD 可达性。使用后置标签时，核对合并后的远端 main，用 `git tag <tag> <verified-commit>` 在该提交创建本地标签；若标签已存在，先核实其实际目标。缺少 Git 对象时补齐后重试，范围漂移时按实际范围重新建单并批准。在获批会话独立执行 `git push origin refs/tags/<tag>` 并核对远端标签。Guard 通过 `proveTagRange` 核验标签范围，证明不足时暂停。
4. 核验远端 main 包含待交付提交或相应受核验的合并结果，再登记回执。实例另有终点时按已授权的阶段、顺序和版本继续，记录实际外部状态。到达本次终点后执行 `forge ledger close <task-id>`。核对 ship 摘要和关账档案保留的逐笔递进见证，包括有效性、实际采信和失效原因。

常规账本操作可按授权委派。`status`、`readiness`、`tip` 用于读取状态和见证，`pr-sync`、`push-sync` 核对远端，`record` 仅登记允许的手工证据，`review-record` 如实登记实际评审会话和版本，`close` 核对就绪条件及阻断项。强制关账须另获操作者授权并填写原因。

主会话可用一条单行消息批量批准同类单号，例如 `批准 <id1> <id2>` 或 `approve <id1>, <id2>`。发版单与豁免单均支持空格、中英文逗号分隔。执行前逐项核对批准结果。

证据豁免仅满足对应的验收项，交付终点仍需实际回执。

### 生产交付

1. 确认任务终点和各挂载分支的 HEAD。生产标签要求 `prod`。操作者确认调整终点后执行 `forge ledger retarget <task-id> --endpoint prod --reason <text>`。
2. 执行 `forge ledger readiness <task-id> --json`，核对各仓当前 HEAD 的验证、评审和 blocker。补齐缺口后用 `forge ledger runbook create --task <task-id> --title <text> <actions>` 登记。Forge 会复查就绪条件及拟登记动作的必需 CI。跨仓分波时，为同一 OPEN 任务重复传 `--repo <repo>`，声明本波涉及的全部仓。共享 SQL 和 Kubernetes 命令沿用本波范围。把同波且应一起兑现的 PR、SQL、after-merge Tag 和预期重启登记在一张单里，每波单独批准和完成。任务保持 OPEN，直到全部波次及终点见证齐备。
3. 向操作者展示发版单范围。
   - 普通发版单在主会话收到单独的 `批准 <rb-id>` 后执行获批动作，再执行 `forge ledger runbook complete <rb-id>`。
   - 精确快轨按下文取得主会话批准，再执行 `forge ship run --envelope <ft-id>`。执行器核验动作回执并完成发版单。
4. 读取部署目标的实际状态，核对终点及候选 SHA。有独立观察动作时使用该观察入口。线上观测优先使用 `gh run watch --exit-status`、`kubectl rollout status --timeout=<时限>` 等带结束条件的阻塞命令。禁止用高频 `sleep` 或 `write_stdin` 短轮询。按实例规则登记部署见证；普通生产任务可用 `forge ledger record <task-id> --repo <repo> --branch <branch> --sha <head> --kind prod --status pass --summary <result>`。全部仓的见证齐备后随即执行 `forge ledger close <task-id>`。

5. 遇工具异常等特殊情况，经操作者明确授权改走人工发布后，先实际核验上线结果并登记 `prod/pass` 回执。若常规关账仍受阻，须再取得操作者对强制关账的明确同意，才可执行 `forge ledger close <task-id> --force-incomplete --reason "<原因>"` 归档。

## 功能线程移交与发布批次

功能线程完成验证及 PR 分诊，逐仓同步 HEAD 后执行 `forge ledger handoff <task-id>`，把 Forge-Task、Verified-Head、Ledger-Tip 见证附入 PR，止于 HANDED_OFF。需改实现时先 `forge ledger resume <task-id>`，复验后重新移交。Rex 中可选 `--notify-session <target>`，或使用 `forge rex handoff <task-id> --to <target>` 投递已有见证；目标须为同工作台唯一且仍在运行的 Codex 会话，`--note` 仅补充事实。核对 `notification` 回执，失败保留移交见证；结果不确定时先核对目标输入，禁止自动重发或改投。接收方自行核验再按原权限建批或吸收，禁止转交任何人工审批、撤销或豁免指令。

发布线程用 `forge ledger release create --title "<title>" --from-handoffs` 或显式任务列表建批，`forge ledger release verify <rel-id>` 核验实时 PR。出现版本漂移时暂停相应批次并退回功能线程。使用 `forge ledger release runbook <rel-id>` 汇集确定的动作，在主会话取得精确批准。获批主会话按返回的 `human_merges` 顺序和发版单动作逐项核对规范 PR URL、源分支、目标分支、固定 HEAD、必需检查及可用的 base 证据。核对通过后用 `gh pr merge <pr> --merge --match-head-commit <head>` 提交，随后核验远端结果。平台拒绝或命令异常时先核实远端，无法确认成功再请操作者处理。授权失效、证据不足或漂移时暂停相关项，保留已确认结果。发布线程刷新各仓固定目标分支的 origin 跟踪引用，运行 `forge ledger release verify <rel-id>` 核验远端结果及固定 HEAD 可达性。核验通过后记录其余已批准动作的回执，再完成 runbook 及 release。

命名交付终点会在批次 runbook 的 `actions.release_observers` 中列出各阶段的动作 ID、目标和版本。发布后执行 `forge ledger release observe <rel-id>` 读取目标侧状态。所有观察器确认对应版本已完成后，账本记录工具回执，再执行 `forge ledger release complete <rel-id>`。重复观察会记录目标状态的变化；若观察器执行失败、返回未知状态或目标回报的动作及版本不符，本次观察会使先前的通过回执失效。须等同一批次、动作和版本重新确认完成后方可关账。

## Fast-Track

规格冻结后可立即运行 `forge ledger fast-track prepare <task-id> --to <endpoint> --paths <globs>`，将任务、冻结摘要、仓库、路径、规模上限及有序交付阶段展示给批准人。后期已有精确动作时可另传 `--runbook <rb-id>`；此时由操作者在主会话单独发送一次 `快轨批准 <ft-id>` 即可同步批准绑定的 PENDING 发版单，无需先单独 `批准 <rb-id>`。同一会话可单独发送 `快轨撤销 <ft-id>` 撤销 ACTIVE 授权。PENDING 授权可用 revoke 撤销。

按任务 base_sha..HEAD 校验范围，核对冻结测试锁、候选版本、评审、验证与必需 CI。已批准的交付节点覆盖发布对应工作分支、创建 PR 和通过平台合并该候选版本所需的动作。按绑定的目标与 HEAD 调用合并，随后读取平台合并提交与目标引用。独立部署按实际声明的阶段直接查询部署端。直推使用普通 Git 快进推送并独立读取远端 SHA。遇非快进拒绝时记录分叉及当前版本，保留现场。仅登记了标签动作时才核对标签目标。

在同一获批会话运行 `forge ship evaluate --envelope <ft-id>` 后用 `forge ship run --envelope <ft-id>` 兑现。每一步核对策略、时效、冻结范围、版本、CI、评审与外部状态。前置授权在已批准边界内解析最终版本和资源。每次写入前重新核验，遇越界、漂移或无法核验的目标即停止。预览只核对。精确计划和准备锚点都具有有效节点授权时，执行器用 `gh pr merge <pr> --merge --match-head-commit <head>` 提交合并，并读取远端目标、tree、父提交和最终必需检查。重试时读取逐项回执，已合并的 PR 直接核验结果。平台拒绝或命令异常时先核实远端，无法确认成功再请操作者处理。旧信封缺少精确绑定时须重新登记并批准。已绑定精确计划但缺少自动合并节点授权时，可重新登记并批准，或按既有授权人工处理并核验真实回执。文件禁区由 `forbidden_paths` 判断，SQL 执行动作受 `forbid_db_rw` 约束。生产迁移另行显式审批的实例可调整 `**/migrations/**`。

**输出与完成条件**为每仓版本、终点、远端观测结果、回执和账本状态。移交要有可核验的见证；中断保留已完成项与待人工处理的具体条件。

### 自定义上线阶段的回执

在实例的 `extensions` 下分别登记交付动作和只读观察动作。阶段绑定动作、终点、版本和观察入口。影响目标的部署清单可列入 `inputs`，路径相对动作工作目录，执行时核对已登记清单。程序与文件访问由运行环境控制。

```yaml
actions:
  submit: {purpose: deliver, cwd: ".", argv: ["bun", "ops/submit.ts"], inputs: ["ops/manifest.json"]}
  status: {purpose: observe, cwd: ".", argv: ["bun", "ops/status.ts"], inputs: []}
stages:
  rollout: {action: submit, observe: status}
delivery: {endpoint: rollout, stages: [ship, rollout]}
```

两个程序接收相同的 `FORGE_ACTION_ID`、`FORGE_ENDPOINT`、`FORGE_ACTIVE_STAGE` 与 `FORGE_APPROVED_HEADS`。独立部署直接执行获批动作，并核对目标侧部署回执。项目使用合并事件触发部署时，按该项目配置先核对合并结果，再观察部署状态。`FORGE_APPROVED_HEADS` 是按仓排列的 `[{repo,head}]`。提交程序使用动作 ID 标记目标作业。观察程序通过只读凭据查询目标端的实际作业、部署版本与终点，在标准输出返回 JSON。例如：

```json
{"state":"completed","action_id":"ft-123/1","endpoint":"rollout","versions":[{"repo":"api","head":"0123456789abcdef0123456789abcdef01234567"}]}
```

观察程序使用 `absent` 表示目标不存在，`pending` 表示执行中，`failed` 表示失败。初次观察为 absent 时可以提交一次。提交后目标返回 absent 时，保留提交意图并转人工核对。目标返回 pending 时，在原批准会话使用本次授权编号重跑 `forge ship run --envelope <ft-id>` 查询进度。只有目标返回 `completed` 且动作、终点及全部版本匹配时才记录成功。观察程序非零退出、被终止或超时时，快轨转人工并保留提交意图。检查具体动作在目标端的状态并修复观察程序后再人工恢复。目标返回失败或版本不符时也暂停核验。

## 运行产物与收尾

关账前若核心栈、目录结构或对外包边界有变化，复核 repo card 与实例的 `tech_stack` 记录是否仍准确。

独立于 `forge verify` 的手工终验，包括全量端到端、压测和人工走查，必须使用 `forge ledger record --kind manual --status pass|fail`（语法概览）按实际结果登记。该回执进入 `verify` 归因和未解决失败门禁。禁用 `note` 替代。

`pass|fail` 表示二选一。先将 `TASK` 设为任务 ID，`REPO` 和 `BRANCH` 设为任务已挂载的仓库名和分支，`HEAD` 设为实际验收的完整提交 SHA，`SUMMARY` 设为非空的实际结果摘要。验收通过时执行以下命令。验收失败时将 `--status pass` 改为 `--status fail`，在摘要中记录实际失败项和观测结果。

```sh
forge ledger record "$TASK" --kind manual --status pass --summary "$SUMMARY" \
  --repo "$REPO" --branch "$BRANCH" --sha "$HEAD"
```

当前冻结周期内同仓、分支、HEAD 的 manual/fail 须经后续同键 manual/pass 覆盖。带缺口关账须由操作者明确同意，`--force` 与 `--force-incomplete` 均须附非空原因。

交付报告逐项列出所有 amend、具体理由和批准情况，区分本次明确批准与无人值守的夹具或接线修复。单列 readiness 中仍有效的人工不修复和风险接受处置，包含 waiver_id、review_seq、角色、原风险等级、理由、重议条件及人工审批 seq；核对其适用性，其他证据缺口和独立门禁仍须满足。

收集验收报告、日志和回执并保存到任务运行目录顶层，及时清理临时克隆和重型压测目录。建议在任务 checkout 内单独执行 `forge ledger close <task-id>`，避免拼接 heredoc 或切分支。

关账后并列执行 `forge git sweep --task <task-id>` 和 `forge ledger prune --heavy-runs --task <task-id>` 预览。核对分支、工作树、保留项与删除范围，经确认后分别加 `--apply`。禁止临时移出 `.workbench/runs/` 绕过重型运行产物清理。通过 `extensions.runs_cleanup.protect_globs` 声明保留项。
