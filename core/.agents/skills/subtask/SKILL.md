---
name: subtask
description: 仅在操作者显式要求开启子任务或调用 $subtask 时使用。在独立会话按编号选父任务，同需求 QA、缺陷修复和继续迭代默认留在原任务原分支。
---

# 子任务

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

仅在操作者显式要求开启子任务或调用 `$subtask` 后，在独立会话执行下列流程。同需求 QA、缺陷修复和继续迭代默认留在原任务原分支，禁止自行拆账、切分支。

普通问题和裁决在 Rex 且 `forge rex status --json` 显示 `ask_attemptable: true` 时优先使用同步 `forge ask --json`（参数见 `forge ask --help`），只采用 `answered` 的完整答案。`ask_available: true` 表示客户端能力已证实，Guard 才会强制分流。非 Rex 或原生能力不可用时优先用 `request_user_input` 或 `request_user_input_async`，或单独简短提问并立即结束本轮。取消或超时须尊重操作者意图，禁止代选。

Forge 审批短语仅由操作者在有权主会话单独发送一行，或由 Rex 的 Forge: Approve Pending… 面板经操作者明确确认后提交该单行；均须核对既有 UserPromptSubmit 人工见证与账本结果。禁用 `forge ask`、`request_user_input` 或 `request_user_input_async` 收集这些短语。

开子账或重开子任务时，账本依次采用 `--session-id`、`CODEX_THREAD_ID`、`FORGE_SESSION_ID` 中首个有效值。若与父任务最近一次开账或重开的会话相同，命令退出 1，账本保持原样。确需拆分时，另开独立会话运行 `$subtask`。重开已有子任务时使用与父任务独立的会话。

1. 先用 `$ready` 核对工作台，再运行 `forge ledger list --json`，保留 `parent_task_id` 为 `null` 且状态为 `OPEN` 或 `HANDED_OFF` 的全部任务。逐项用 `forge ledger memory <parent-id> --json` 补查，连续编号展示任务 ID、标题、挂载仓、逐仓最新 FAT 和评审状态、子任务总数与 `pending_absorb` 待处置数。保留本轮编号和 ID 的对应关系。Rex 原生能力可用时，从当前工作台优先调用 `rex do forge_select_parent --args <json> --timeout 360000ms`（JSON 的 `cwd` 为当前工作目录），由操作者在 Forge: Select Parent Task 面板选择；核对 `answered` 返回的 task_id 与实际候选映射。取消时暂停，无客户端或原生能力不可用时沿用编号选择流程。无候选时提示使用 `$feature` 或 `$bugfix`，结束本次流程。
2. 等操作者选择编号，再按原编号对应的 ID 重查任务状态及父子关系；原生面板选择则按返回的 task_id 同样重查。编号无效或父任务已失去资格时重新列出候选。执行 `forge ledger memory <parent-id>`，展示父任务简报，再等待操作者确认增量要求与范围。收到这两次输入后才建独立短分支并开子账。
3. 用 `$grill` 对齐范围，按 `$feature` 的准入条件选择规格深度。轻量模式用 `--depth targeted` 和 `scope.md`。完整模式用 `--depth full` 和 `ssot.md`、`tech-spec.md`、`test-spec.md`。只为受影响仓从获准的父任务分支当前提交或新仓合法基线建立独立短分支。已有仓的基线遵循父任务基线校验。子任务分支须有别于父分支、main 和默认分支。用 `forge ledger open <child-id> --parent <parent-id> --title "<title>" --endpoint <local|push|fat> --depth <targeted|full>` 开独立子账，逐仓用 `forge ledger attach <child-id> --repo <repo> --branch <branch>` 挂载，包括范围内父任务未挂载的新仓。遵守实例支持、会话归属和动作授权。禁止再嵌套、合入主干或生产发布。

   获取和推送同址的命名远端可使用有效的本地 remote HEAD。Forge 不会自动刷新该引用。远端默认分支改名后，刷新前可能漏拦新默认分支并继续拦截旧分支。先用 `git fetch <remote>` 更新远端跟踪引用，再运行 `git remote set-head <remote> -a`。有分离推送地址时，Forge 查询实际推送端的默认分支。遇到解析失败时核对该地址与连接。

4. 按冻结规格独立实施和测试，执行独立 `$review`。逐 repo 按有效验证环境执行 `forge verify --task <child-id> --repo <repo>`，配置为 `isolated` 时追加 `--isolated`。可在获准的 FAT 环境做人验。满足子账终点与关账条件后独立执行 `forge ledger close <child-id>`。

子任务的初始分叉点 P0 为挂载的 `base_sha`，仅负责 P0..C_end 的开发、评审、验证、可选中间环境验收和关账。禁止同步或合入父分支在 P0 后的更新，禁止子任务合回父分支。review-plan、readiness 或关账报告引入父分支更新时，恢复为仅含子任务改动的分支，由父任务负责集成。父任务独占合并、冲突解决、父分支演进的语义适配、合并边复核和集成验证，完成后执行 ledger absorb。

关账后输出实际父子 ID 和逐仓接入说明。已有仓先合入父分支，冲突解决提交单独增量评审。新仓由父会话直接接收子分支。给出替换为实际 ID 的 `forge ledger absorb <parent-id> --child <child-id>` 及 `forge ledger absorb <parent-id> --child <child-id> --discard --reason "<实际理由>"`，由父会话按 `$ship` 指引处置。
