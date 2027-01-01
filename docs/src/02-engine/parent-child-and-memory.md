# 父子任务、Absorb 与 Task Memory

假设一个功能已经冻结范围，实施中又发现需要补做一项独立兼容工作。
直接在父分支追加提交，会把原有范围、补充要求和各自的验证结果混在一起。
另开一个完全无关的任务，又很难判断父任务何时可以依赖它的结果。

v0.13.33 的 Mode A 采用两层任务和短分支。子任务独立完成约定范围，保留自己的规格、
提交、评审和关账记录。父会话在接收时固定子任务的关账版本，并补齐集成之后的证据缺口。
两层关系使待处置范围可以从直接子任务算出，也限定了谁能在何处接收结果。

## 子任务在独立分支内结束

```mermaid
flowchart TD
    Parent["选择活跃顶层任务"] --> Scope["确认增量承诺和受影响 repo"]
    Scope --> Depth["确认推荐规格深度"]
    Depth --> Branch["建立独立短分支和子账"]
    Branch --> Verify["完成独立评审与验证"]
    Verify --> Close["在获准终点关闭子任务"]
    Close --> Owner["父会话核对关账版本"]
    Owner --> Existing["已有 repo 先合入父分支"]
    Owner --> New["新 repo 接管子分支"]
    Owner --> Discard["带原因放弃剩余范围"]
    Existing --> Bind["登记吸收并核对证据"]
    New --> Bind
    Bind --> Ready["重新检查父任务 readiness"]
    Discard --> Ready
```

工作 thread 先列出 `OPEN` 或 `HANDED_OFF` 的顶层任务，展示编号及任务 ID。
操作者选择后，重查父任务仍有资格，再确认追加要求和范围。

按以下决策表从上到下分档，强制完整模式优先。

| 准入判断 | 规格深度 |
| --- | --- |
| 涉及计费、积分或权益、认证或授权模型、并发锁或跨存储事务、破坏性 API 或数据库迁移、核心状态机、跨仓协调、超过 200 行手写生产代码（即便不超过 5 个文件），或操作者明确要求完整模式 | `--depth full`，`ssot.md`、独立派生的 `tech-spec.md` 与 `test-spec.md`，规格评审与 full 角色 |
| 无上述强制项，且三项同时满足：单仓局部小增量（约不超过 200 行手写生产代码或不超过 5 个手写生产文件）；范围局部或纯增量且不涉高风险；单份 `scope.md` 可明确正反验收 | 默认 `--depth targeted`、`scope.md`、light 及触发角色。例：接口加字段或统计、单开关、查询扩展、文案文档、单点修复 |
| 其他情况 | `--depth full`，完整规格、规格评审与 full 角色 |

建分支及开子账前，先展示推荐深度和一句理由，由操作者单行确认或在准入范围内调整。
该表为工作指引，CLI 不设代码规模门禁。

已有 repo 从获准的父分支提交起步，新 repo 从合法基线起步。
只为受影响 repo 建独立分支，逐 repo 挂载到新子账。

子任务按确认后的规格深度独立冻结、实施、测试、评审和验证。
子账终点只能是 `local`、`push` 或 `fat`，交付范围仍取决于实例支持和实际授权。
到达终点且就绪后单独关账。父任务不能作为自己的子任务，子任务也不能继续嵌套。
未处置的活跃子任务，以及已经关闭仍待吸收或放弃的子任务，会出现在父任务的就绪缺口中。

### 分支约束同时覆盖工作树和交付入口

父子挂载校验会读取 Git 对象和分支引用。子分支要存在，不能与父分支、`main`、`master` 或 repo 默认分支同名。
已有父挂载时，如果省略子任务基线，使用相应父分支当前 HEAD。
提供显式基线时，该提交必须能从一个明确的父分支追溯，且是子分支 HEAD 的祖先。
新 repo 也要能解析指定基线，省略时以子分支 HEAD 为基线。

引擎通过 Git common dir 识别 repo 身份，因为不同目录的 linked worktree 实际共享同一套对象和引用。
挂载必须指向工作台内可以核验的 repo，
并阻止父任务在活跃子任务期间把同一个 repo 的子分支再次挂给自己。

Guard 会从会话归属和可定位的 checkout 识别子任务，并检查可识别的本地合并、推送、PR 写入和生产动作。
例如创建、改目标或合并 PR 时，会核对相应平台 repo 的目标或默认分支。
受保护分支、生产动作或无法确认安全目标的调用可能被拒绝。
如果目标尚未创建或被同一命令链前序操作改变，Guard 会拒绝无法确定目标的 `git merge` 或 `git pull`。
先单独完成检出或 worktree 创建，再单独执行合并或拉取，由 Guard 重新核验目标。
账本的交付入口也检查子任务边界，FAT 等动作要走可核验的获批入口。
平台权限和分支保护由部署方落实。

**代码路标。** `core/.agents/skills/subtask/SKILL.md` 描述父任务选择和范围确认，
`src/ledger/task-lifecycle/tasks.ts` 和 `src/ledger/child-facts/child-attachments.ts` 维护挂载约束，
`src/guard/child-task.ts`、`src/guard/child-gh.ts` 及 `src/ledger/child-policy/child-delivery.ts` 核对交付边界。

## 父会话按关账版本处置结果

常规子任务关账把每个挂载的基线、分支、HEAD 和挂载事件序号写入 `TASK_CLOSED`，
并记录冻结轮、证据起始序号与验证深度。父会话接收的是这次快照，
以后同名分支继续前进，也不会改变已经关账的候选。

`absorb` 要求顶层父任务为 `OPEN`，子任务是它直接关联的 `CLOSED` 任务。
父会话身份取最近一次打开或重开父任务的会话。若父任务已移交，先 `resume`，
该操作保留既有会话归属。命令核对子任务事件链及关账绑定，再按 repo 计划和写入处置。

### 已有 repo 先集成，新 repo 沿用子分支

已有 repo 先在父分支集成关账的子提交，再用 `absorb` 登记。
引擎检查父分支仍沿已登记的历史前进，并证明子任务关账 HEAD 是目前父 HEAD 的祖先。
例如 squash 或 cherry-pick 可以产生相同内容，父分支仍可能没有包含子任务的原始提交。
强推导致此前的父 HEAD 不可达，也会阻止吸收。

如果父任务尚未挂载该 repo，父会话可直接接管子分支。
账本建立父任务挂载，沿用子分支、基线、工作树和已关闭 HEAD。
项目存在歧义挂载或同一 Git 历史被多个 repo 标识指代时，先明确 repo、分支和工作树的对应关系。
父任务的测试锁覆盖新 repo 时，引擎按该次接收检查锁定路径与关账版本、已跟踪文件和现有锁是否一致。

下面两种命令分别适用于逐 repo 接收和明确放弃剩余结果。

```sh
forge ledger absorb <parent-id> --child <child-id> --repo <repo>
forge ledger absorb <parent-id> --child <child-id> --discard --reason "<实际理由>"
```

`--repo` 可以重复。不传 repo 时默认接收全部剩余 repo。
`--discard` 要求非空原因，且不接受 `--repo`，处置当前剩余范围并保留 Git 历史。
强制关闭或带未解 blocker 的子任务不能吸收，可以放弃，或在尚未被处置时重开并补齐。
父任务已有任何处置记录后，即使其他 repo 仍待处置，也不能再重开该子任务。

吸收只读 Git 来证明目标并更新账本。命令不会代做 Git 合并。
若账本链头、checkout 或策略在处理过程中改变，本次事务可能拒绝写入。
已登记的相同处置可以返回原回执。换一个放弃理由或试图吸收已放弃的 repo 会报错。
处置后先查看结果中的证据缺口，再读取父任务 readiness。

**代码路标。** `src/ledger/absorb/child-closure.ts` 固定关账快照，
`src/ledger/absorb/absorb.ts` 计划 Git 证明并事务写入处置，
`src/ledger/child-facts/children.ts` 用关账记录计算待处置范围及父会话身份。

## 吸收把原始证据重新绑定到父任务

`CHILD_ABSORBED` 同时记录实际接收的提交范围和可以引用的证据。
引用由原始事件的序号和摘要定位，原评审会话、报告以及验证结果继续属于子账。
读取时再次根据父任务当前冻结轮、证据起始序号、挂载生命周期及基线筛选适用的吸收记录。
还要核对子关账事件的序号和摘要、当时的 repo 分支及挂载身份。
父任务重新冻结或 detach 后重新挂载，同一 repo、同一分支也可能需要重新取证。

### 评审覆盖按提交图计算

子任务的一份通过评审，只能为它实际评过的提交、且同时进入这次父任务增量的部分提供覆盖。
引擎把子范围和父接收增量按提交身份取交集，按父任务当前路径策略和角色要求，
与父账已有评审合并计算。父任务在吸收前的前缀仍需要父账证据，后续父分支新增的修改也要按适用范围复核。

例如父分支和子分支分开前进，两边分别有评审。
合并没有额外修改时，可以按各自已评区间核对覆盖。
若合并提交加入了冲突解决，提交图会识别出额外差异，要求对应角色覆盖合并边。
原报告摘要和对应的评审版本都要能核验。曾经阻断的区间还要能找到明确解决它的原生评审记录。
回执会列出按角色和提交范围计算的缺口，供后续增量评审。

### 验证继承检查的是父候选

父接收候选与子关账 HEAD 的 Git tree 必须完全相同，合并提交本身可以使用不同 SHA。接收时核对
子关账前精确 HEAD 的最新适用正式回执。配置为 `worktree` 的 repo 接受 `worktree` 或 `isolated` 回执，
配置为 `isolated` 时仅接受 `isolated`。按回执实际环境重算子 HEAD 和父候选两端策略，
核对 `policy_sha256`、验证与关账深度及非空、完整、有序的阶段。启动失败及较新的适用失败保留阻断效力。

继承新回执还要求父、子任务在同一 repo 下的挂载基线相同，且各自从基线到候选得到的规范变更集相同。
吸收规划和 readiness 重读时均重新核对回执的 `base_sha` 与 `changed_files_sha256`。
任一绑定不同或无法证明一致时，合法吸收仍可登记，父任务须重新验证以满足就绪门槛。
无新绑定字段的历史回执沿用原继承条件。子任务含显式缩减的验证回执不能跨任务吸收；父任务需要命名计划时，须补齐当前父候选的相应 `required_profiles` 门槛。

通过回执含基线豁免时，逐阶段核查原 `bw-` 批准、对应 repo、阶段和冻结轮，以及有效定向测试。
readiness 标出子任务 ID、原 verify 序号、豁免编号、批准与定向测试序号。该见证只用于此次继承的验证结果。

树或策略不符、回执不足时，合法合入可以登记。候选继续前进、重冻、挂载失效或原证据无法核实时，
当前 readiness 停用继承结果。需要父重验时，按提示执行 `forge verify --task <parent> --repo <repo>`，
配置为 `isolated` 的 repo 追加 `--isolated`。

### 锁测基线按文件连续更新

已有 repo 的父任务处于 `FROZEN` 时，先从吸收前父提交核对当前有效锁测值。
若子任务增量触及父锁测，必须以子任务正常关账时的锁测、最终 Git 对象及全套必需角色的独立评审证明修改。
父侧合入区间须与已证明的子任务增量相符，合入产生的额外修改或不同文件对象会阻断这次锁测更新。
父分支原有且合入未改变的内容可以保留，因此文件级的锁测更新可适用于异树接收。

获准的路径随 `CHILD_ABSORBED` 原子保存新路径摘要和 Git blob，连同子任务 ID 与原关账序号和摘要。
规格状态按当前冻结轮回放各次吸收，先前锁定的其他路径继续检查，重冻时改用新的快照。
吸收前的漂移或吸收后的未授权修改仍会报告。详见[文件摘要与契约用例锁](spec-and-freeze.md#文件摘要与契约用例锁)。

### 必需证据按 repo 与 kind 采信

父任务处于 `FROZEN` 且接收候选与子关账 HEAD 同树时，按当前 `required_evidence` 逐项查找子任务
同 repo、精确关账 HEAD 的通过回执，包括 FAT。经 `ledger advance` 推进、仍可重验且恰好指向该 HEAD 的证明也可沿用。
较新的适用失败、单独豁免和其他 repo 的回执均不能作通过依据。父候选自身的适用结果优先，父失败须按既有规则处理。
父候选、冻结轮、挂载、适用类别或原证据发生变化时，readiness 重新判断。交付终点仍需要实际回执。

**代码路标。** `src/ledger/absorb-facts/absorb-evidence-bindings.ts` 筛选关账、冻结和挂载绑定，
`src/ledger/absorb-facts/absorb-review-sources.ts` 核验评审来源，
`src/ledger/absorb-facts/absorb-review-graph.ts` 组合原生及继承覆盖，
`src/ledger/absorb-facts/absorb-verification.ts` 核对原始正式回执及适用阶段豁免。

## Task Memory 从账本重算现场

Task Memory 在一个 SQLite 读取快照中投影任务状态、父子关系、待接收范围、已锁定裁决、
未解 blocker 和逐 repo 最近的证据。规格部分显示最近一次人工确认的序号和 SSOT 摘要。首次冻结前，已有确认回执的规格状态仍为 `NONE`。若可读取摘要吻合的冻结 SSOT，还会摘取标题和不变量。
整个过程按固定规则选择、清洗和截断字段，零 LLM 调用。
缺少规格文件或摘要漂移会显示原因，避免把现有文件内容误作已冻结的承诺。

```sh
forge ledger memory <task-id>
forge ledger memory <task-id> --json
forge ledger memory <task-id> --json --refresh
```

默认输出有长度上限的 Markdown，`--json` 提供结构化字段，仍包含有界的 `markdown`。
两种读取都从已提交账本重算。加 `--refresh` 时，会原子替换
`.workbench/runs/<task-id>/memory.md`，内容与这次渲染的 Markdown 一致。
缓存也会在相关事务成功提交后自动更新。父子生命周期变化会影响父任务的投影，
接收或放弃还会刷新关联的子任务。写入失败不撤销已经提交的账本事件。

Markdown 最多 4096 个 UTF-8 字节，按 Specification（当前冻结、确认及核心不变量）、Repositories（实时 HEAD、评审及验证）、Blockers、Decisions（最近的活跃决定优先）、Session Relay、Evidence details 的次序安排。段落过长时缩减细节，留空间给其他核心段。
JSON 保留全部 repo 和子任务。证据应同时读取证据状态与新鲜度。
`fresh` 说明绑定成立，结果仍可能是 `fail`。`stale` 表示绑定或证据当前不足，`missing` 表示缺少回执。
`pending_absorb` 只列已经关闭而仍待处置的子任务，活跃的子任务可在 `children` 查到。
做正式交付决定时使用 readiness。

已启用 [Phase Checkpoint](phase-checkpoint.md) 的任务还会优先展示 Phase，包含当前阶段 ID、状态、
逐仓最新有效签收 SHA、最近转向原因及作废决定数，区分失效历史。
活动阶段验证与最终任务全量要求分别呈现。三个阶段事件使事件之前登记的 Relay 立即标为 `[STALE]` 并降权。
PostCompact 与 SessionStart(compact) 恢复内容优先保留 Phase 关键字段，各自不超过 4500 UTF-8 字节。

### Session Relay 记录 OPEN 任务的接力点

独立阶段结束或主会话已多次压缩（例如至少三次）时，在旧主会话登记进度。

```sh
forge ledger relay "$TASK" --summary "已通过解析器自测" --next "核对帮助输出后提交文档" \
  --completed "解析器实现" --remaining "使用文档" --risk "安装包中的帮助须单独核验"
```

`--summary` 和 `--next` 必填且去掉首尾空白后须有内容。`--completed`、`--remaining` 和 `--risk` 可重复，保留各自的输入顺序和重复项。
Forge 核对任务为 OPEN，并从每个挂载 repo 的任务 checkout 采集实际分支和完整 HEAD，记录当前冻结序号，未冻结时为 `null`。
脱敏后的进度和快照写入 `SESSION_RELAY_RECORDED`，同时更新 `.workbench/runs/<task-id>/relay.md`。
成功 JSON 包含 `task_id`、事件序号 `seq`、`relay_path`、`repos` 和 `guidance`。
`repos` 中每项包含 `repo`、`branch` 和完整的 `head`。以下是成功回执示例。

```json
{
  "task_id": "example-task",
  "seq": 42,
  "relay_path": ".workbench/runs/example-task/relay.md",
  "repos": [
    {
      "repo": ".",
      "branch": "feat/example-task",
      "head": "0123456789abcdef0123456789abcdef01234567"
    }
  ],
  "guidance": "You can safely close the old main session. Open a new main session and run $ready."
}
```

收到成功回执后可关闭旧主会话，另开主会话执行 `$ready`。命令非零退出时保留旧主会话，按错误修复后重试。

- **参数或任务错误。** 核对任务 ID 对应一个 OPEN 任务，并补齐非空的 `--summary` 和 `--next`。
- **checkout 采集失败。** 检查错误涉及的挂载 repo，确认任务 checkout 可读取、检出挂载分支且能解析完整 HEAD。
- **持久化失败。** 检查账本和卡片目录的写入权限，确认已有的 `relay.md` 是只有一个硬链接的常规文件。如果报错提示无法恢复卡片，先用 `forge ledger memory "$TASK" --json` 核对已提交的接力，修复卡片路径或权限问题后重新登记，由成功的登记重建卡片。

Memory、会话启动和压缩恢复在原有任务范围内显示 OPEN 任务的最新接力，账本保留历史。JSON 中 `relay.repos[].head` 是记录时的快照，`repos[].live_head_sha` 是当前 checkout 的实时 HEAD，`repos[].head_sha` 仍用于证据绑定。摘要过长时用 `forge ledger memory "$TASK" --json` 查完整接力。读取投影的 `relay.stale` 与 `relay.stale_reasons` 表示快照是否已过期及原因。冻结序号变化、Relay 后规格修订、冻结、确认、决定或取代决定事件，或记录的仓库绑定、可得实时 HEAD 变化，均标记过期。新鲜时为 false 和空数组。过期 Relay 在 Markdown 及压缩恢复中只显示一至两行 `[STALE]` 提示，保留 JSON 原始记录；新鲜 Relay 使用核心状态后的余量。同一主会话从工作台根登记决定、修订、冻结等写账事件后可由 session_match 聚焦任务，无需先写 Relay。

`stale_reasons` 的原因按以下顺序输出。

- `freeze_changed` 表示当前非空冻结序号与记录时不同。
- `event:<event_type>#<seq>` 表示 Relay 后同任务发生的 `SPEC_AMENDED`、`SPEC_FROZEN`、`SPEC_CONFIRMED`、`DECISION_LOCKED` 或 `DECISION_SUPERSEDED` 事件，按事件序号升序排列。
- 按 repo、branch 排序检查记录的挂载。`attachment_missing:<repo>:<branch>` 表示原挂载不存在。若挂载仍存在，`bound_head_changed:<repo>:<branch>` 表示已登记的绑定 HEAD 不同，`live_head_changed:<repo>:<branch>` 表示可读取的实时 HEAD 不同，两者依次输出。

示例（JSON 节选）

```json
{
  "relay": {
    "seq": 42,
    "stale": true,
    "stale_reasons": ["freeze_changed", "event:SPEC_FROZEN#44", "live_head_changed:app:topic"]
  }
}
```

实时 HEAD 不可得时不会生成 `live_head_changed` 原因。即使原因数组为空，也应检查 `repos[].live_head_sha` 是否可得，才能确认实时 HEAD 是否一致。

任务进入 HANDED_OFF、CLOSED 或 CANCELLED 后，活跃投影即隐藏接力。Relay 保留任务状态、thread 权限、审批和证据效力，发版队列继续由 `handoff` 管理。

### 三个 Hook 衔接写入和接续

```mermaid
flowchart TD
    Tool["PostToolUse 识别工具结果"] --> Event["定位任务并登记可归属证据"]
    Event --> Commit["提交账本事件"]
    Commit --> Cache["刷新任务及关联缓存"]
    Commit --> Snapshot["从账本读取有界简报"]
    Start["SessionStart 请求当前简报"] --> Snapshot
    Compact["压缩后 SessionStart 或 PostCompact"] --> Snapshot
    Compact --> Rules["补入核心及可读的本地约定"]
    Snapshot --> Thread["接手 thread 核对任务现状"]
    Rules --> Thread
```

- **PostToolUse** 根据 Shell 命令、工作目录和返回结果筛选证据。无法识别命令或缺少可归属结果时可以提前返回。
  成功登记后由账本事务的提交后发布刷新缓存。单看命令历史无法确定证据已入账。
- **SessionStart** 在账本启用且数据库存在时，从只读快照构建活跃任务简报。
  先展开会话事件关联的活跃任务，再补充当前目录所在的最具体 checkout 对应的活跃任务。
  其余 OPEN 或 HANDED_OFF 任务各用一行显示任务号、状态、标题和挂载分支。
  摘要最多八项、4096 字节，有待发布移交时可一并提示。超出预算可用 `forge ledger memory <task-id> --json` 查阅。
- **压缩恢复**在 `source=compact` 的 `SessionStart` 通过 `hookSpecificOutput.additionalContext` 补入应急态、核心规则、聚焦任务记忆和本地规则，总量最多 4,500 UTF-8 字节。为核心状态、最近决定、本地规则或重读提示留空间，过长细节标示省略。ACTIVE 应急提示展示单号、有效或到期待结账、当前会话权限、全局锁、禁止委派与退出命令。独立 `PostCompact` 事件用 `systemMessage`，继续使用原有本地约定预算。见 [Hook 的压缩预算](guard-and-hooks.md#压缩恢复预算)。

**代码路标。** `src/ledger/memory/memory.ts` 与 `src/ledger/memory/memory-evidence.ts` 生成投影，
`src/ledger/base/memory-events.ts` 和 `src/ledger/memory/memory-refresh.ts` 选取提交后的刷新范围，
`src/ledger/memory/memory-file.ts` 原子发布缓存。
`core/.codex/hooks.json` 声明 Hook，`src/hooks/classify.ts` 按事件分派，
`src/hooks/memory-context.ts` 和 `src/hooks/post-compact.ts` 组织恢复内容。
