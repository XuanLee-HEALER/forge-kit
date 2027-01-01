# 12. Rex 原生终端协作

在多个 Codex 会话并行处理任务时，操作者需要及时发现哪个会话等待决定，以及批准动作属于哪个任务。[Rex](https://www.superlogical.com/rex) 的 macOS 原生界面可以呈现问题、任务导航和人工审批，并提供会话状态通知。Forge 的 Rex 集成为可选功能，普通终端及 CI 可以继续使用相同的 CLI 和批准流程。

## 安装与能力检查

在 Rex 终端进入已初始化工作台后，安装原生集成并查看状态。Custom UI 接口要求 API revision ≥ 17；实际客户端能力仍须探测。

```sh
forge rex install
forge rex status --json
forge doctor --json
```

安装将 `forge_kit.lua` 放入 `~/.config/rex/`，在 `init.lua` 追加受管 `pcall(require, "forge_kit")` 区块。重复安装不会重复注册，提供 `--config-dir <path>` 选择目录、`--no-reload` 跳过重载。若重载失败，已就位的文件保留，在 Rex 执行 `rex config reload` 后再检查 Action 面板。

`forge rex status --json` 和 Doctor 报告环境、CLI、API revision、Custom UI、安装配置及问答能力。磁盘检查默认使用 `~/.config/rex/`，自定义目录应结合安装结果的 `managed` 字段和 Rex 实际加载的配置核实。未安装 Rex 本身不导致 Doctor 失败；用 `forge rex uninstall` 可移除原生集成的受管 Lua 内容，保留用户其他配置。

## 普通问答

`forge ask` 用于选择验证环境、澄清范围等普通决策，支持单选、多选、自填、文本输入及多题向导。Agent 在 `ask_attemptable: true` 时优先尝试原生问答；`ask_available: true` 代表已确认有可用客户端，Rex 上下文中的 Guard 据此引导 `request_user_input` 和 `request_user_input_async` 使用 `forge ask`。

```sh
forge ask --json --title '选择验证环境' \
  --options '[{"label":"本地"},{"label":"隔离"}]'
forge ask --json --title '补充验收条件' --placeholder '输入条件' --timeout 120
```

每题 `--timeout` 默认 120 秒，须大于 0 且至多 3600 秒。`--multiple` 与 `--allow-other` 互斥，向导通过 `--questions` 提供有唯一 ID 的题目。单题使用固定题 ID `question`，成功返回形状如下。

```json
{"status":"answered","answers":{"question":{"kind":"option","option_id":"2","label":"隔离"}},"interrupted_question_id":null,"detail":null}
```

只有 `status=answered` 且退出码 0 表示回答完成，其余状态如 `cancelled`、`timeout`、`no_client`、`unsupported`、`busy`、`failed` 均表示互动未完成。向导保留已回答题及 `interrupted_question_id`，程序应解析 stdout 并结合 stderr 检查参数或错误诊断。取消和超时后先核实用户意图，客户端缺失或不兼容时使用原问答工具或直接提问。

首次连接可能呈现 `ask_attemptable: true`、`ask_available: false` 和 `reason: "unverified"`，此时可尝试原生问答，原工具也仍然可用。只有实际答题成功且期间唯一客户端身份及版本均可验证时，才能确认客户端支持；该客户端断开、版本改变或探测失败时旧证据失效。返回 `unsupported` 后，同一已识别客户端集合维持不支持状态，集合变化后可重新尝试。

## 命令面板与任务导航

Rex 的 Action 面板以当前工作台和发起窗格定位操作范围。普通问答入口由 `forge ask` 发起，任务导航和批准则由操作者选择面板条目。

| 面板 | 用途 |
| --- | --- |
| Forge: Approve Pending… | 查看并单独批准或撤销待处理动作 |
| Forge: Task Status & Gaps | 查看活跃任务及就绪缺口，打开存在的规格、评审材料或 Observatory |
| Forge: Open Observatory | 打开实例或任务观测台 |
| Forge: Select Parent Task | 独立子任务选择顶层 OPEN 或 HANDED_OFF 父任务 |

`forge rex navigation --json` 在工作台内查询 `tasks`、`parents` 和 `observatory`，`--root-only` 仅返回工作台根。查询会省略不可用资源，观测台尚未登记时可按[上手指南](../00-start/quick-start.md)启动服务。父任务选择成功返回 `status=answered` 与 `task_id` 后仍要重查资格、展示父任务简报并取得独立子会话的增量及范围确认，才进入建账步骤。

## 人工批准与恢复

`forge rex pending --json` 列出工作台待批准项和允许撤销项，使用 `--session <session-id>` 可按实际主会话核实交付和关联授权资格。面板在操作者选择条目后展示目标、摘要、版本、范围、风险、影响及时效，再由操作者确认。远端证据不可用或核查超时时可能返回 `unverified`，此时应核实具体候选并在网络恢复后重新查询；缺少该字段也不能作为所有远端核查已完成的证明。

```mermaid
flowchart TD
    Pending["当前会话待审批项"] --> Select["操作者选择精确目标"]
    Select --> Confirm["面板展示并人工确认"]
    Confirm --> Submit["向原主会话提交一次单行"]
    Submit --> Hook["UserPromptSubmit 核对内容与绑定"]
    Hook --> Ledger["账本记录批准见证"]
```

审批前须核实面板绑定的目标主会话、窗格与输入框为空，确认后面板仅发送一次对应单行并回车。`submitted` 表示投递完成，批准以 UserPromptSubmit Hook 记录的 `actor=human` 见证和账本校验为准。下列人工单行仍可在有权主会话输入，普通问答不能替代这些批准。

| 对象 | 批准 | 撤销 |
| --- | --- | --- |
| 规格 | `确认规格 <task-id>` | — |
| Runbook | `批准 <rb-id>` | `撤销 <rb-id>` |
| Fast-Track | `快轨批准 <ft-id>` | `快轨撤销 <ft-id>` |
| Review / Baseline Waiver | `批准 <rw-id>` / `批准 <bw-id>` | 按原人工流程 |
| Break-Glass | `进入应急模式 <bg-id>` | `撤销应急模式 <bg-id>` |

关联 Runbook 的快轨批准和撤销受原单状态、批准会话及期限约束，面板显示联动及期限取早规则，最终仍须经过领域校验。审批发送结果不明时先查账本与终端是否仍有待发内容，禁止自动重发；若旧绑定失效拒绝同字节的人工行，按照 Hook 指引使用等效人工别名重新确认。再次从面板提交前须确定前次结果并重新展示当前动作，已进入的应急模式按原结账流程结束。

## 通知与跨窗格隔离

等待普通问答时通知为 `question`，需要人工批准时为 `permission`。客户端可根据通知类型和自身设置显示 Dock 角标、声音及 Tab 提示，例如等待审批的红点。评审必须成功记录且触发熔断，才通知 `blocked:permission` 并等待人工批准；普通 blocked 评审不触发此通知，成功记录 pass 或经人工批准的 `review-resume` 后恢复 working 状态。

Codex 0.180+ 的共享 `app-server-daemon` 可被多个窗格共用，其继承环境 (`REX_BLOCK`、`REX_SESSION` 等) 可能属于最初启动该进程的窗格。通知路由因此核实真实进程归属；非 Rex 环境及 CI 跳过 OSC 通知。OSC 是终端控制序列，Forge 用它发送程序状态。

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

共享 daemon 可能忽略窗格的环境变量。若只在一个窗格中停用 Rex 原生问答，使用以下方式启动独立 Codex 进程。

```sh
FORGE_REX_ASK=off codex --no-daemon
```

## 自动命名与三层消歧

根 Codex 的 SessionStart Hook 为会话分配 `<workbench-slug>-<MMDD>-<NN>` 编号，恢复或上下文压缩时复用原编号。Rex 环境中尽力重命名发起 pane（窗格），仅在能确认 window 中只有一个 pane 时同时改名。登记文件位于 `$XDG_DATA_HOME/forge-kit/sessions.jsonl`，未设置时为 `~/.local/share/forge-kit/sessions.jsonl`，改名失败不阻止会话启动。

共享 daemon 触发 SessionStart 时，环境中的 `REX_BLOCK` 可能缺失或无法使用。候选必须属于同一工作台，能核实终端及其前台 Codex 身份，并排除仍被其他存活会话占用的窗格。唯一候选可直接进入身份复验，多个候选只在非 compact 的 SessionStart 中按以下顺序消歧。

1. 查询每个候选的 `program_status`。`app`、`effective_app`、`owner.name` 均为 `codex`，`owner.pid` 等于前台 PID，且 `working` 状态更新时间在 SessionStart 前后 5 秒闭区间内，构成邻近活动证据；唯一活跃者优先，多者直接放弃选择。
2. 所有状态均可判定且没有邻近活动时，通过编号格式或同工作台历史标签判断是否已命名；唯一未命名候选优先。缺失或非法标签使本层无法判定。
3. 当标签均可判定而未命名数量无法确定唯一目标时，检查原候选的进程启动时刻；在 SessionStart 秒值向前 120 秒至该秒值闭区间内唯一启动者可被选中，否则放弃选择。

查询失败、超时、非法记录或 Codex 身份冲突时放弃整组选择，不能只使用成功返回的子集。合法空记录、明确非活跃和过期状态可以继续判断，前两层冲突或证据不完整时不得依靠启动时间打破冲突。进入锁内仍需复验占用与候选身份，登记后改名前再次核实；没有确证目标时正常登记会话但不改名。

```sh
forge rex sessions --days 7 --limit 20
forge rex sessions --dir /path/to/workspace --json
```

查询按开始时间倒序展示名称、目录、会话、关联任务、审计及 token 用量，缺少关联证据时保留会话并标明缺失。`--dir` 与各搜索词为大小写不敏感匹配，`--limit` 最后截断结果。发现串扰时首先核查共享 daemon、stderr 类型、原始窗格和账本归属，避免借重发审批试探目标。

## 代码路标

- 问答、能力、面板和审批：`src/rex/ask.ts`、`status.ts`、`ask-switch.ts`、`pending.ts`、`navigation.ts`、`submission.ts` 与 `core/rex/forge_kit.lua`。
- 会话、目标消歧及通知：`src/rex/sessions.ts`、`session-target.ts`、`session-disambiguation.ts`、`notify.ts`、`notify-target.ts`；评审熔断通知见 `src/cli/ledger/cli-evidence.ts`。
