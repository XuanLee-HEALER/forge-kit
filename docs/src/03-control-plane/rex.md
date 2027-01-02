# 14. Rex 原生终端协作

当多个 Codex 会话分别实现订单筛选、复核权限和执行验证时，操作者需要知道问题由哪个会话发起，以及批准会落到哪项任务。[Rex](https://www.superlogical.com/rex) 的 macOS 原生界面呈现问答、任务导航、人工审批和会话通知。普通终端及 CI 仍可使用同一 CLI 和批准流程，Rex 集成可选。

## 安装与能力检查

在 Rex 终端进入已初始化的工作台并安装集成。Custom UI 接口要求 API revision 至少为 17，实际客户端能力由状态探测确认。

```sh
forge rex install
forge rex status --json
forge doctor --json
```

安装将 `forge_kit.lua` 放入 `~/.config/rex/`，在 `init.lua` 追加受管 `pcall(require, "forge_kit")` 区块。重复安装不重复注册，用 `--config-dir <path>` 选择目录、`--no-reload` 跳过重载。重载失败仍保留文件，在 Rex 执行 `rex config reload` 后再检查 Action 面板。

`forge rex status --json` 和 Doctor 报告环境、CLI、API revision、Custom UI、安装配置及问答能力。磁盘检查默认使用 `~/.config/rex/`，自定义目录应结合安装结果的 `managed` 字段和 Rex 实际加载的配置核实。缺少 Rex 不导致 Doctor 失败，用 `forge rex uninstall` 可移除原生集成的受管 Lua 内容，保留用户其他配置。

## 普通问答

例如 Agent 需要确认订单筛选的验收环境，可以直接在发起任务的终端询问操作者。回答将返回发起命令，供该会话继续确定规格或执行方案。

`forge ask` 用于选择验证环境、澄清范围等普通决策，支持单选、多选、自填、文本输入及多题向导。Agent 在 `ask_attemptable: true` 时优先尝试原生问答；`ask_available: true` 表示确认客户端可用，Rex Guard 据此引导 `request_user_input` 和 `request_user_input_async` 使用 `forge ask`。

```sh
forge ask --json --title '选择验证环境' \
  --options '[{"label":"本地"},{"label":"隔离"}]'
forge ask --json --title '补充验收条件' --placeholder '输入条件' --timeout 120
```

每题 `--timeout` 默认 120 秒，须大于 0 且至多 3600 秒。`--multiple` 与 `--allow-other` 互斥，向导通过 `--questions` 提供有唯一 ID 的题目。单题固定 ID 为 `question`，成功返回示例如下。

```json
{"status":"answered","answers":{"question":{"kind":"option","option_id":"2","label":"隔离"}},"interrupted_question_id":null,"detail":null}
```

只有 `status=answered` 且退出码 0 表示回答完成，其余状态如 `cancelled`、`timeout`、`no_client`、`unsupported`、`busy`、`failed` 均为未完成。向导保留已回答题及 `interrupted_question_id`，解析 stdout，结合 stderr 排查参数或错误。取消和超时后先核实用户意图，客户端缺失或不兼容时使用原问答工具或直接提问。

首次连接可能呈现 `ask_attemptable: true`、`ask_available: false` 和 `reason: "unverified"`，此时可尝试原生问答，原工具也仍然可用。答题成功且期间唯一客户端身份及版本均可验证方能确认支持，断开、版本改变或探测失败使证据失效。返回 `unsupported` 后，同一已识别客户端集合维持不支持状态，集合变化后可重新尝试。

## 命令面板与任务导航

Action 面板依据工作台及发起窗格定位。Agent 发起 `forge ask`，操作者在面板选择任务导航和批准。

| 面板 | 用途 |
| --- | --- |
| Forge: Approve Pending… | 查看并单独批准或撤销待处理动作 |
| Forge: Task Status & Gaps | 查看活跃任务及就绪缺口，打开存在的规格、评审材料或 Observatory |
| Forge: Open Observatory | 打开实例或任务观测台 |
| Forge: Select Parent Task | 独立子任务选择顶层 OPEN 或 HANDED_OFF 父任务 |

`forge rex navigation --json` 在工作台内查询 `tasks`、`parents` 和 `observatory`，`--root-only` 仅返回工作台根。查询会省略不可用资源，观测台尚未登记时可按[上手指南](../00-start/quick-start.md)启动服务。选择返回 `status=answered` 与 `task_id` 后，重查资格、展示简报并取得子任务增量及范围确认再建账。

## 人工批准与恢复

确认订单筛选规格或批准交付时，操作者需要核对候选范围，再向有权主会话提交正式批准。Rex 将该任务的待批准事项映射到终端面板，并保留原流程要求的人工见证。

`forge rex pending --json` 列出工作台待批准项和允许撤销项，使用 `--session <session-id>` 可按实际主会话核实交付和关联授权资格。选择条目后面板展示目标、摘要、版本、范围、风险、影响及时效供人工确认。远端证据不可用或核查超时时可能返回 `unverified`，此时应核实具体候选并在网络恢复后重新查询；缺少该字段也不能作为所有远端核查已完成的证明。

```mermaid
flowchart TD
    Pending["当前会话待审批项"] --> Select["操作者选择精确目标"]
    Select --> Confirm["面板展示并人工确认"]
    Confirm --> Submit["向原主会话提交一次单行"]
    Submit --> Hook["UserPromptSubmit 核对内容与绑定"]
    Hook --> Ledger["账本记录批准见证"]
```

审批前须核实面板绑定的目标主会话、窗格与输入框为空，确认后面板仅发送一次对应单行并回车。`submitted` 表示投递完成，批准以 UserPromptSubmit Hook 记录的 `actor=human` 见证和账本校验为准。批准单行可在有权主会话输入，普通问答不能代替批准。

自动接力新会话若登记为仅供自动化使用，其身份可用于接力与移交通知，但不能用于面板审批。此时由操作者在有权主会话人工输入批准单行。原会话经严格直连重新登记，或在同一工作台正常恢复（resume）且独立复验与旧登记不同的 daemon 模式前台 Codex 进程身份后，可恢复原面板审批资格。身份缺证时继续使用人工单行。

| 对象 | 批准 | 撤销 |
| --- | --- | --- |
| 规格 | `确认规格 <task-id>` | — |
| Runbook | `批准 <rb-id>` | `撤销 <rb-id>` |
| Fast-Track | `快轨批准 <ft-id>` | `快轨撤销 <ft-id>` |
| Review / Baseline Waiver | `批准 <rw-id>` / `批准 <bw-id>` | 按原人工流程 |
| Break-Glass | `进入应急模式 <bg-id>` | `撤销应急模式 <bg-id>` |

关联 Runbook 的快轨批准和撤销受原单状态、批准会话及期限约束，面板显示联动及期限取早规则，最终仍须经过领域校验。投递结果不明时查账本和终端待发内容，禁止自动重发。旧绑定失效拒绝同字节人工行时，依 Hook 指引以等效人工别名重新确认。再次从面板提交前须确定前次结果并重新展示当前动作，已进入的应急模式按原结账流程结束。

## 通知与跨窗格隔离

多个会话同时工作时，通知应送到实际发起命令的窗格。问答与审批还须分别核实消息接收方和正式批准的目标。

> 终端使用 TTY 字符设备连接前台程序，多个窗格可以各自拥有不同的 TTY。共享 Codex daemon 则可能代表多个窗格处理请求，仅凭 daemon 的环境变量无法证明发起者。OSC（Operating System Command）是一类终端控制序列，可向终端传递程序状态。ForgeKit 依据进程身份、设备和会话绑定验证路由，无法确定唯一目标时放弃原生投递。

等待普通问答时通知为 `question`，需要人工批准时为 `permission`。客户端按设置显示 Dock 角标、声音及 Tab 提示，如审批红点。评审必须成功记录且触发熔断，才通知 `blocked:permission` 并等待人工批准；普通 blocked 评审不触发此通知，成功记录 pass 或经人工批准的 `review-resume` 后恢复 working 状态。

Codex 的共享 `app-server-daemon` 可被多个窗格共用，其继承环境 (`REX_BLOCK`、`REX_SESSION` 等) 可能属于最初启动该进程的窗格。Forge 因此核实真实进程归属，并通过 OSC 发送状态；非 Rex 环境及 CI 跳过此通知。

```mermaid
flowchart TD
    Notice["Rex 状态通知"] --> TTY{"stderr 是 TTY"}
    TTY -->|是| Direct["直接投递状态"]
    TTY -->|否| Observe["核实本地块与真实祖先链"]
    Observe -->|唯一且稳定| Device["非阻塞投递到已验证设备"]
    Observe -->|daemon、冲突或未知| Ignore["放弃本次通知"]
```

stderr 接入管道时，只在当前受控块与进程祖先链唯一对应当前用户拥有的 macOS TTY 字符设备（真实终端）时才投递通知。核实内容包括 PID、UID、TTY、启动时间、进程组和快照一致性，进程角色分类保留 argv 元素的原始边界。经过共享 daemon、出现冲突、超时或设备不可写时放弃通知，JSON 输出和原命令退出状态保持正常。

普通问答的路由单独核实，可在发现过期的块选择器时丢弃，并仅在目标唯一时携带重新证实的会话及块。审批还需面板绑定、准确内容和 Hook 见证。托管运行可设置 `FORGE_REX_ASK=off`、`0` 或 `false` 停用原生问答，合法请求立即返回 `no_client`、`detail: "disabled"` 并退出 1，其他 Rex 能力继续使用。

共享 daemon 可能忽略窗格的环境变量。单窗格停用 Rex 问答时启动独立 Codex 进程。

```sh
FORGE_REX_ASK=off codex --no-daemon
```

## 自动命名与三层消歧

操作者可以通过会话编号快速定位任务所在窗格。自动命名需要验证窗格的实际前台程序及其会话归属，避免把正在处理另一任务的终端改名。

根 Codex 的 SessionStart Hook 为会话分配 `<workbench-slug>-<MMDD>-<NN>` 编号，恢复或上下文压缩时复用原编号。Rex 环境中尽力重命名发起 pane（窗格），仅在能确认 window 中只有一个 pane 时同时改名。登记文件位于 `$XDG_DATA_HOME/forge-kit/sessions.jsonl`，未设置时为 `~/.local/share/forge-kit/sessions.jsonl`，改名失败不阻止会话启动。

共享 daemon 触发 SessionStart 时，环境中的 `REX_BLOCK` 可能缺失或无法使用。候选必须属于同一工作台，能核实终端及其前台 Codex 身份，并排除仍被其他存活会话占用的窗格。唯一候选可直接进入身份复验，多个候选只在非 compact 的 SessionStart 中按以下顺序消歧。

1. 查询每个候选的 `program_status`。`app`、`effective_app`、`owner.name` 均为 `codex`，`owner.pid` 等于前台 PID，且 `working` 状态更新时间在 SessionStart 前后 5 秒闭区间内，构成邻近活动证据；唯一活跃者优先，多者直接放弃选择。
2. 所有状态均可判定且没有邻近活动时，通过编号格式或同工作台历史标签判断是否已命名；唯一未命名候选优先。缺失或非法标签使本层无法判定。
3. 当标签均可判定而未命名数量无法确定唯一目标时，检查原候选的进程启动时刻；唯一在 SessionStart 前 120 秒至当时闭区间内启动的进程可选，否则放弃。

查询失败、超时、非法记录或 Codex 身份冲突时放弃整组选择，不能只使用成功返回的子集。合法空记录、明确非活跃和过期状态可以继续判断，前两层冲突或证据不完整时不得依靠启动时间打破冲突。进入锁内仍需复验占用与候选身份，登记后改名前再次核实；没有确证目标时正常登记会话但不改名。

```sh
forge rex sessions --days 7 --limit 20
forge rex sessions --dir /path/to/workspace --json
```

按开始时间倒序列名称、目录、会话、任务、审计及 token 用量，关联缺证时保留会话并标明缺失。`--dir` 与各搜索词为大小写不敏感匹配，`--limit` 最后截断结果。发现串扰时首先核查共享 daemon、stderr 类型、原始窗格和账本归属，避免借重发审批试探目标。

## 自动接力与定向移交

订单筛选的服务实现结束后，主会话可以登记接力并在独立的新会话中继续页面联调。发布或父会话需要接收已经移交的成果时，也可以向一个明确的会话传递见证。两种操作均先依账本确认事实，再尝试 Rex 动作。

接力有两种入口，按场景二选一。需要同时登记和派生时执行以下命令。

```sh
forge ledger relay order-filter --summary "服务端筛选已完成" --next "页面联调" --spawn --json
```

如果希望先独立登记，再派生新会话，则执行以下两步。已有当前有效的接力记录时，只需执行第二步。

```sh
forge ledger relay order-filter --summary "服务端筛选已完成" --next "页面联调"
forge rex relay order-filter --layout tab --json
```

同一序号不会重复创建。默认 `--layout split` 新建分屏，`tab` 对应同一 Rex session 中独立 window，可用 `--focus` 请求焦点。新 Codex 主会话在规范工作台根启动，仅带字面指令 `$ready order-filter`，由 SessionStart 正常登记和命名。接力登记可能仅用于自动化，面板审批资格与恢复条件见[人工批准与恢复](#人工批准与恢复)。

回执的 `status`、`relay_seq`、`block_id`、`guidance` 表示实际动作及恢复指引，组合命令在账本回执中追加 `spawn`。只有新窗格与对应新会话已就绪才返回 `spawned`，无需等后续任务完成。`skipped` 表示重复或见证无效，`unavailable` 表示环境或 CLI 不可用，`failed` 表示动作或就绪失败。结果不确定时先核对可能已创建的窗格，明确未创建才可安全重试，也可手工启动新会话执行 `$ready order-filter`。

移交通知同样有两种入口，二选一即可。重复调用通知会再次尝试投递，同一有效见证与可达目标可能再次收到消息。尚未登记移交时，可同时登记并通知。

```sh
forge ledger handoff order-filter --notify-session "$TARGET" --json
```

如果希望先单独登记移交，再通知目标，则执行以下两步。已有当前有效的移交见证时，只需执行第二步。

```sh
forge ledger handoff order-filter
forge rex handoff order-filter --to "$TARGET" --note "服务端与页面验收已结束" --json
```

通知使用当前 HANDED_OFF 见证中的任务、分支、已验 HEAD、PR 和 Ledger-Tip，`--note` 仅补充事实。接收会话须自行核验见证，再按原有权限处理发布或吸收。目标使用 `forge rex sessions --json` 查到的完整会话名、session ID 或 block ID，必须唯一且属于同一规范工作台，不能指向当前会话或当前窗格。投递前检查窗格存活及登记的前台 Codex 进程身份，发送文本和提交前再次核验目标与见证。

下表是移交对象的状态，组合命令在原账本回执中追加 `notification`，包含 `status`、`target`、`detail`、`guidance`。`dispatched` 代表已提交文本，接收者处理结果需独立核验。

| 状态 | 含义与处理 |
| --- | --- |
| `dispatched` | 已定向投递，等待接收方核验 |
| `unreachable` | 目标缺失、已退出或身份无法确认，核对登记及进程 |
| `ambiguous` | 匹配多个目标，重新确认唯一完整标识 |
| `unavailable` | 非 Rex 或 CLI 不可用，手工交接有效见证 |
| `denied` | 越界、自投或含人工审批内容，检查合法事实和目标 |
| `failed` | 见证无效或发送故障，先核对账本；结果不确定时先检查目标是否已有未提交输入 |

移交载荷及最终文本均检查人工批准、撤销和豁免语法及危险终端输入，命中即拒绝，不向目标发送内容或按键。两种操作都保留已提交的账本见证，独立 Rex 命令不会再写接力或移交事件。JSON 回执区分账本写入与外部结果，未兑现自动化通常退出 1，成功和确定已派生的幂等跳过退出 0。人工恢复时仅交接有效事实，批准仍由有权主会话的操作者按原流程提交。

## 代码路标

- 问答、能力、面板和审批：`src/rex/ask.ts`、`status.ts`、`ask-switch.ts`、`pending.ts`、`navigation.ts`、`submission.ts` 与 `core/rex/forge_kit.lua`。
- 会话、目标消歧及通知：`src/rex/sessions.ts`、`session-target.ts`、`session-disambiguation.ts`、`notify.ts`、`notify-target.ts`；评审熔断通知见 `src/cli/ledger/cli-evidence.ts`。
