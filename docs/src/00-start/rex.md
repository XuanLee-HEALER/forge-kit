# Rex 原生问答、审批与会话

macOS 上的 [Rex](https://www.superlogical.com/rex) 可以将 Codex 工作中的取舍问题、待批准动作和任务导航呈现在原生界面。此集成为可选功能，普通终端及 CI 可继续使用 Forge CLI 和现有流程。

## 安装与检查

在已安装 Forge 的 macOS 上，安装 Rex（原生 Custom UI 要求 API revision ≥ 17，目标为 Rex 1.0.1 rev 31）。在 Rex 中进入已初始化的工作台，再执行：

```sh
forge rex install
forge rex status
forge doctor --json
```

安装将 `forge_kit.lua` 放入 `~/.config/rex/`，并在 `init.lua` 追加一个受管 `pcall(require, "forge_kit")` 区块。重复安装不会重复注册。支持 `--config-dir <path>` 指定目录及 `--no-reload` 跳过重载。安装结果分别说明文件变更与重载结果；如果文件已经就位但重载失败，在 Rex 中执行 `rex config reload`，再检查状态。

`forge rex status --json` 报告 Rex 环境、CLI、API revision、Custom UI 与受管配置的健康状态，并探测问答 Action 当前是否可以尝试（`ask_attemptable`）及是否已证实有可用客户端（`ask_available`）。`forge doctor --json` 包含同类 Rex 信息。Rex 缺失本身不会导致 doctor 失败。状态检查不修改配置；遇到归属冲突需检查现有 Lua 配置，保留用户原有内容。`status` 和 `doctor` 的磁盘探测固定使用 `~/.config/rex/`。若安装时指定了 `--config-dir`，以安装报告中的 `managed`（`file`、`wiring`、`current`、`complete`、`conflict`）和指定目录中的 `forge_kit.lua`、`init.lua` 受管区块核实文件。确保 Rex 实际加载该目录，再在客户端执行 `rex config reload` 并检查 Action 面板；默认目录的状态报告可能仍为 `not_installed`。

托管运行可设置 `FORGE_REX_ASK=off`、`0` 或 `false`，忽略首尾空白与大小写。此时 `status` 与 `doctor` 仍报告环境、CLI、API 和受管配置事实，跳过问答 Action 能力探测，两个问答能力字段均为 `false`，`reason: "disabled"`、`detail: null`。其他 Rex 功能继续可用。未设、空值或其他值保持默认交互；取消设置即可恢复。

Codex 0.180+ 的共享 app-server-daemon 可能忽略窗格的环境变量。单个窗格需要停用 Rex 原生问答时，用 `FORGE_REX_ASK=off codex --no-daemon` 启动。

评审记录成功且触发熔断时，Rex 才收到等待人工批准的阻断通知。普通 blocked 评审不触发该通知；成功记录 pass 或经人工授权的 review-resume 后恢复 working 状态。

卸载原生集成时执行 `forge rex uninstall`，同样支持 `--config-dir` 和 `--no-reload`。卸载仅移除受管 Lua 内容，用户键位、其他配置及 CLI 工作流继续可用。

若状态报告的 `reason` 为 `failed`，按 `detail` 检查已加载 Action 的工作台解析等故障。例如 Rex 服务的 PATH 需要能找到 forge。首次连接、重载配置或缺少可验证的客户端身份时，`ask_attemptable: true`、`ask_available: false` 和 `reason: "unverified"` 表示可尝试原生问答，原问答工具继续可用。实际问答成功且期间仅有一个身份与版本均明确的连接客户端时，才能确认该客户端支持问答。只要已证实的客户端仍处于同一连接身份、同一版本，其他客户端加入或离开不影响这一证据。多个未证实客户端同时连接时，单次回答无法确定由哪一个客户端作答，仍保留原工具。已证实的客户端断开、版本变化或客户端列表探测失败时取消此前证据。实际问答返回 `unsupported` 后，同一已识别客户端集合报告不支持问答，Guard 放行原工具；集合变化后可重新尝试。

## 面板与任务导航

在 Rex 的 Action 面板中可以找到以下入口。操作作用域取自当前工作台和发起窗格。

| 面板 | Action | 用途 |
| --- | --- | --- |
| Forge: Approve Pending… | `forge_approve` | 选择并单独确认审批或允许的撤销动作 |
| Forge: Task Status & Gaps | `forge_task_status` | 查看活跃任务及 readiness 缺口，打开已存在的规格、评审文件或 Observatory |
| Forge: Open Observatory | `forge_open_observatory` | 打开当前工作台或指定任务的观测台 |
| Forge: Select Parent Task | `forge_select_parent` | 子任务流程中选择顶层 OPEN 或 HANDED_OFF 父任务 |

两个问答 Action `forge_ask_pick` 与 `forge_ask_input` 通常由 `forge ask` 调用。程序化调用 Action 时，须提供绝对 `cwd`，与发起终端属于同一工作台；实际作用域由 Rex 的发起窗格和会话核实。下列路径和 ID 为示例，需换成实际工作台及任务。

```sh
rex do forge_approve --args '{"cwd":"/path/to/workspace"}' --timeout 720000ms
rex do forge_task_status --args '{"cwd":"/path/to/workspace"}' --timeout 720000ms
rex do forge_open_observatory --args '{"cwd":"/path/to/workspace","task_id":"example-task"}'
rex do forge_select_parent --args '{"cwd":"/path/to/workspace"}' --timeout 360000ms
rex do forge_ask_pick --args '{"cwd":"/path/to/workspace","timeout":120,"question":{"id":"env","question":"验证环境？","multiple":false,"allow_other":false,"options":[{"id":"1","label":"本地"},{"id":"2","label":"隔离"}]}}' --timeout 180000ms
rex do forge_ask_input --args '{"cwd":"/path/to/workspace","timeout":120,"question":{"id":"note","question":"补充条件？","placeholder":"输入条件"}}' --timeout 180000ms
```

问答 Action 接收规范化的单题 `question` 对象、以秒为单位的 `timeout`（大于 0 且至多 3600）以及 `cwd`。选项须有唯一字符串 `id` 和 `label`，可附 `description`；文本题可带 `placeholder`、`value`。原生交互还受 Rex CLI 请求超时约束，直接调用时通过 Rex 的 `--timeout` 设置足够的请求等待时间，覆盖弹窗与前后文核实。`forge_open_observatory` 省略 `task_id` 时打开工作台首页。审批面板始终需要操作者选择及确认。

Action 返回带 `status` 的对象，可能附 `detail`。问答成功返回 `{"status":"answered","answer":{"kind":"text","text":"补充条件"}}`（其他 answer 形状见下节）。父任务选择成功返回 `status=answered`、`task_id`、`task`（含任务简报、缺口等），仍须重查资格、展示父任务简报，并在独立会话取得操作者对增量需求和范围的第二次确认，才能建短分支和子账。导航打开成功返回 `opened`，审批投递成功返回 `submitted`，随后须等待账本见证。`no_candidates` 表示没有候选，`unavailable` 表示资源缺失或已失效；`cancelled`、`timeout`、`no_client`、`unsupported`、`busy`、`failed` 表示互动未完成。取消后保留人工流程；忙碌时先结束已有互动，拒绝或失效时重新查询当前工作台及对应对象。审批发送结果不明时遵循下节的恢复规则。

导航的只读查询为 `forge rex navigation --json`，须在已初始化工作台目录或其子目录执行。`--root-only` 仅返回 `{"workbench_root":"/path/to/workspace"}`。完整查询返回如下形状（无活跃任务、未登记或服务不可用时的示例）。

```json
{"workbench_root":"/path/to/workspace","tasks":[],"parents":[],"observatory":null}
```

`tasks` 包含 OPEN、HANDED_OFF 项，`parents` 为其中无父任务的候选；每项包含 `task_id`、`parent_task_id`（无则 `null`）、`title`、`status`、`endpoint`、`verification_depth`、`open_blockers`、`updated_at`、`gaps`、`resources` 和 `brief`。`gaps` 为字符串数组，`resources` 为 `{label,target}` 对象数组（仅已核实的文件路径或 Observatory URL；缺失资源省略），`brief` 为父任务简报对象或 `null`。无候选时相应数组为空。未找到工作台时命令失败；查询不会建账或打开资源。

Observatory 未登记、服务或目标文件不可用时，面板会报告缺失。可按[上手指南](quick-start.md)启动工作台观测台，再尝试打开目标。

## 普通问答

原生问答支持单选、多选、带自填选项的单选、文本输入和按顺序展示的多题向导。例如：

```sh
forge ask --json --title '选择验证环境' \
  --options '[{"label":"本地","description":"使用本机夹具"},{"label":"隔离","description":"使用独立检出"}]'
forge ask --json --title '补充验收条件' --placeholder '输入条件' --timeout 120
forge ask --json --questions '{"questions":[{"id":"env","header":"环境","question":"验证环境？","options":[{"label":"本地","description":"本机夹具"},{"label":"隔离","description":"独立检出"}]},{"id":"note","question":"补充条件？"}]}'
```

单题 `--multiple` 启用多选，`--allow-other` 允许自填，两者互斥。向导按题使用 `multiple`、`allow_other`。单题使用固定题 ID `question`，向导题必须提供唯一字符串 `id` 和非空 `question`；选项 `label` 必填，未指定 `id` 时按顺序生成字符串 `"1"`、`"2"` 等。`--timeout` 是每题超时，默认 120 秒，接受大于 0 且至多 3600 的有限秒数。完整调用参数见 `forge ask --help`。

成功时退出 0，`--json` 将一个结果对象写入 stdout。例如上面的单题选择隔离环境后：

```json
{"status":"answered","answers":{"question":{"kind":"option","option_id":"2","label":"隔离"}},"interrupted_question_id":null,"detail":null}
```

`answers` 按题 ID 映射，四种答案分别使用如下字段。

| `kind` | 答案对象示例 |
| --- | --- |
| `option` | `{"kind":"option","option_id":"2","label":"隔离"}` |
| `options` | `{"kind":"options","option_ids":["1","2"],"labels":["本地","隔离"]}` |
| `other` | `{"kind":"other","text":"其他环境"}` |
| `text` | `{"kind":"text","text":"补充条件"}` |

向导中途取消时仍输出单个 JSON 对象，退出 1。

```json
{"status":"cancelled","answers":{"env":{"kind":"option","option_id":"1","label":"本地"}},"interrupted_question_id":"note","detail":null}
```

`detail` 为诊断字符串或 `null`。程序应分别读取 stdout 与 stderr：互动失败时仍解析 stdout 并保留已答题，若 JSON 参数或选项校验出错，命令也可能退出 1 且无 JSON，此时检查 stderr 后修正参数。只有 `status=answered` 表示全部问题回答完成。`cancelled`、`timeout`、`no_client`、`unsupported`、`busy`、`failed` 均为未完成状态，向导保留已回答题和 `interrupted_question_id`。取消或超时后先检查用户意图；没有客户端、API 不兼容或加载失败时可改回原问答工具或单独文本提问。并行弹窗占用时先结束已有互动。只在 Rex 上下文且 `ask_available: true` 时，Guard 才拒绝原工具调用并引导 `request_user_input` 与 `request_user_input_async` 改用 `forge ask`。

托管运行关闭原生问答后，合法的单题或向导请求立即退出 1，输出 `status: "no_client"`、`answers: {}`、首题的 `interrupted_question_id` 与 `detail: "disabled"`。参数校验保持有效，不出现弹窗或等待。改用原生提问工具或在聊天中提问，Guard 继续执行其他保护检查。

## 人工批准与恢复

`forge rex pending`（加 `--json` 可供程序读取）列出当前工作台可确认的规格及待审批单，单独列出允许撤销的授权。面板先选择条目，再展示具体目标、摘要、版本、范围、风险、影响和时效。Mac 或 iOS 操作者必须明确确认具体动作；Review Waiver 展示原风险等级及重议条件，Baseline Waiver 展示绑定失败证据与豁免范围。两者仍须人工裁决。

```sh
forge rex pending --json
forge rex pending --session example-session --json
```

省略 `--session` 时列出工作台范围内的候选，不能据此认定当前会话有权执行每项动作。传入实际 Codex 主会话 ID 后按会话检查交付资格、会话相关的撤销资格及关联快轨的批准资格：例如带 ACTIVE 快轨的 Runbook 撤销与 ACTIVE 快轨自身撤销须符合批准会话；关联已批准 Runbook 的快轨批准须由同一批准会话发起且原单未过期。原单仍待批准时也可能列出关联快轨，批准会联动批准原单；若原单已获批准，快轨到期时间取新 TTL 与原单到期时间中的较早者。快轨条目的 `summary.stages` 展示有序阶段，`impact.linked_runbook` 提示联动批准，`timing.linked_runbook_expires_at` 和 `timing.expiry_rule` 展示关联期限和取早规则。所有条目仍须经过最终领域校验。

批准资格核查超时或显式报告远端证据不可用（`PrUnavailable`）时，JSON 额外返回 `unverified` 数组，列明未核实的批准项（`kind`、`id`、`action`），文本输出与面板提示清单核查未完成。精确远端读取快速失败时也可能排除批准候选而不追加 `unverified`。未见该标记不能据此认定全部远端核查已完成。已独立核实的其他候选仍可操作。预期候选缺失时，可用 `forge ledger show <task-id> --json` 核对任务账本，并在网络恢复后以原会话参数重新运行 `forge rex pending --json`（按原查询保留 `--session`）。

核查完整且无匹配条目时的 JSON 为 `{"workbench_root":"/path/to/workspace","pending":[],"revocable":[]}`。`pending` 和 `revocable` 分别列出批准和撤销候选。条目示例：

```json
{"kind":"break_glass","id":"bg-2026-abcd","task_ids":[],"status":"PREPARED","actions":["approve"],"target":"Current workbench","summary":"示例原因","scope":"Emergency mode","versions":null,"risk":null,"impact":"Activate the emergency authorization and global development lock.","timing":{"prepared_at":"2026-01-01T00:00:00Z","ttl_minutes":15},"fingerprint":"<digest>"}
```

`kind` 可为 `spec`、`runbook`、`fast_track`、`review_waiver`、`baseline_waiver`、`break_glass`；`actions` 是 `approve` 或 `revoke` 枚举的数组，`task_ids` 是关联任务 ID 数组。`target`、`summary`、`scope`、`versions`、`risk`、`impact`、`timing` 为随种类变化的脱敏展示字段，不适用时为 `null`。`fingerprint` 为内容一致性摘要。

在审批前核实面板显示的 Codex 主会话编号、目标窗格和输入框为空，在本次提交前勿输入其他内容。确认后仅向已绑定的原主会话发送一次准确的单行并回车。发送结果 `submitted` 表示已提交，批准仍以既有 UserPromptSubmit hook 记录的 `actor=human` 见证和账本校验为准。

下列人工单行路径持续有效。无法使用面板时，由操作者在有权主会话中单独输入对应指令。

| 对象 | 批准 | 撤销 |
| --- | --- | --- |
| 规格 | `确认规格 <task-id>` | — |
| Runbook | `批准 <rb-id>` | `撤销 <rb-id>` |
| Fast-Track | `快轨批准 <ft-id>` | `快轨撤销 <ft-id>` |
| Review / Baseline Waiver | `批准 <rw-id>` / `批准 <bw-id>` | 既有人工流程 |
| Break-Glass | `进入应急模式 <bg-id>` | `撤销应急模式 <bg-id>` |

普通问答不能收集或提交这些审批短语。审批取消、内容变化、授权失效或目标不明时，重新核对账本与会话；若发送结果不明，先检查账本和终端是否仍有待发内容，禁止自动重发。原生提交失败或失效的绑定可能拒绝同字节的人工行，此时按 hook 指引使用既有等效人工别名或允许的另一等效单行重新确认。重新从面板提交前须确定前次结果，并重新展示和确认当前动作。已进入应急模式的单仍按原结账流程结束。

## 通知与会话

等待问答显示 question 状态；审批准备和评审熔断等需要人工介入的情况显示 permission 状态。Guard 的 PreToolUse 拒绝返回 Agent，不触发人工授权等待。Rex 根据客户端设置呈现系统通知、Dock 角标、声音及 Tab 图标。回答后或收到输入时刷新状态。非 Rex 环境与 CI 跳过 OSC 通知。本地 Rex 的 stderr 为 TTY 时直接写入；stderr 接管道时，仅在已证实当前受控块及其本地进程祖先链唯一对应一个当前用户拥有的 macOS TTY 字符设备时，才向该设备非阻塞投递。身份冲突、设备不可写、观测超时或归属不明时放弃本次通知。JSON 输出仍可直接解析，通知失败不改变命令退出状态。

### 前台祖先、共享 daemon 与参数保真

`REX_BLOCK`、`REX_SESSION` 和 `TERM_PROGRAM` 可表明 Rex 环境，但单凭继承的变量无法证明终端归属。共享的 `codex app-server --managed-daemon` 可能带着最初启动窗格的环境，替其他窗格执行任务。对于 stderr 接管道的通知，代码在本机 Rex 会话及受控块中核实前台与子进程、真实 PPID 链、UID、TTY、启动时间和进程组，并复核快照；链经过 daemon 或观测不唯一时停止通知。stderr 本身为 TTY 时保留直接投递路径。

```mermaid
flowchart TD
  A["Rex 状态通知"] --> B{"stderr 是 TTY"}
  B -->|是| C["直接投递状态"]
  B -->|否| D["核实本地块与前台祖先"]
  D -->|唯一且稳定| E["向已证实设备投递"]
  D -->|daemon、冲突或未知| F["放弃本次通知"]
```

普通问答有独立的路由路径。识别到本地 daemon 祖先或块指向其他工作台时，可丢弃过期块选择器；仅在目标唯一时带上重新证实的会话与块选择器，否则交给 Rex Action 处理。审批需要面板提交及 hook 校验一次性绑定和准确内容，不可把普通问答的路由结果作为审批凭据。

进程归属使用 Darwin 的 `KERN_PROCARGS2` 读取有边界的 argv 元素，并绑定到进程快照再次校验。路径含空格、选项的独立参数和提示文本中的空格都必须保留原始边界。分类器只在有效命令及选项位置判断 daemon，无法可靠分类时保守处理；不能把 `ps` 的整行输出按空格拆开再认定进程角色。

Guard 的自动拒绝应核对返回给 Agent 的诊断，修正目标或操作；Rex 的 permission 状态表示存在需要人工注意的流程，例如应急单准备或评审熔断。收到该状态仍需核对明确的待审批单与会话。排查串扰时先核实调用是否在共享 daemon 中、stderr 类型、当前面板与环境，再检查账本；不能用重发审批来试探窗格归属。托管运行禁用问答时仍保留上述通知及审批边界。

代码路标为 `src/rex/notify.ts`、`src/rex/notify-target.ts`、`src/rex/process-identity.ts`、`src/rex/codex-argv.ts`、`src/rex/process.ts`、`src/rex/prompt-binding.ts` 及 `core/rex/forge_kit.lua`。

根 Codex SessionStart 为会话分配 `<workbench-slug>-<MMDD>-<NN>` 编号，同一会话恢复或上下文压缩时复用原编号。Rex 环境中尽力重命名发起 pane，只有能确认 window 仅含一个 pane 时才同时重命名 window。改名失败不阻止会话开始。记录保存在 `$XDG_DATA_HOME/forge-kit/sessions.jsonl`（未设置时为 `~/.local/share/forge-kit/sessions.jsonl`）的私有目录中，无需修改 `~/.codex`。

### 共享 daemon 下的会话登记与改名

共享 daemon 触发根 SessionStart 时，可能没有可用的 `REX_BLOCK`。首先核实候选属于同一工作台、是可观测的终端块、有符合进程关系的前台 Codex 身份，并排除仍被其他存活会话占用的窗格。唯一可用候选沿用身份复验路径；多个可用候选仅在非 compact 的 SessionStart 中按以下顺序消歧。

1. 查询所有可用窗格的 `program_status`。归属已确认的 Codex 记录（`app`、`effective_app`、`owner.name` 均为 `codex`，且 `owner.pid` 等于前台 PID）处于 `working`、更新时间落在 SessionStart 前后 5 秒的闭区间时视为邻近活跃。按窗格计数，唯一活跃者优先；多个活跃窗格直接放弃选择。
2. 全部状态可判定且无邻近活跃时，使用已取得的 block list 标签。标签符合当前工作台的编号格式，或等于同工作台其他历史会话名称，视为已命名。唯一未命名者可被选中，即使前台进程已静置超过两分钟。缺失或非法标签使本层无法判定。
3. 若所有标签均可判定但未命名窗格的数量不能确定唯一目标，使用原全部可用候选的进程启动时间。在 SessionStart 秒值之前 120 秒至该秒值（含两端）内唯一启动的进程可被选中，否则放弃选择。

查询失败、超时、接口缺失、非法记录或 Codex 身份冲突时放弃整组多候选选择，不能只使用成功返回的子集。记录必须有字符串 state 和合法 updated_at；idle、done、blocked、error 及未知状态均不构成活跃证据。
合法无关记录可省略 app、effective_app 或 owner，owner 也可为 null。任一应用标识或 owner.name 指向 Codex，
或 owner.pid 命中前台 PID 时，必须满足上述完整归属条件，即使状态非活跃或已过期。
合法空记录、明确的非活跃记录和过期记录允许继续判断。前两层的冲突或不确定证据不能交给启动时间打破。±5 秒是 Forge 的选择参数，状态更新时间只提供邻近活动证据，Rex 的首条消息及 `/new` 刷新延迟尚未取得真机样本。

状态查询仅在锁外对多个初步可用候选执行，共享 2500 ms 的发现预算；锁内重新检查最新占用与候选身份。证据与当前集合不兼容时放弃多候选推断。锁内沿用 950 ms 预算，保留登记前与改名前的目标复验。没有确定目标或登记前复验失败时，会话仍正常登记，但不写入 `block_id` 和 `process`，也不改名。登记后复验失败时保留已写记录，不改名、不另选目标。

查询会话可按日期、目录、关键词和数量筛选：

```sh
forge rex sessions --days 7 --limit 20
forge rex sessions --dir /path/to/workspace --json
forge rex sessions release
```

结果按开始时间倒序展示 NAME、STARTED、DIR、SESSION、FORGE_TASK、AUDIT、TOKENS。关联来自实际工作台账本及 `.workbench/audit/*/summary.json`，缺少任务、归档或会话用量证据时保留该会话并标明缺失。

`--json` 返回会话对象数组，无匹配时为 `[]`。例如：

```json
[{"name":"workspace-0101-01","started_at":"2026-01-01T00:00:00Z","dir":"/path/to/workspace","session_id":"example-session","forge_task":["example-task"],"audit":null,"tokens":null}]
```

`forge_task`、`audit` 为关联标识数组或 `null`，`tokens` 为会话总 token 数或 `null`（缺失、覆盖不完整或快照不一致）。`--days` 与 `--limit` 接受正整数。`--dir` 匹配工作目录的大小写不敏感子串；先进行日期和目录筛选，再关联各工作台账本及归档。位置参数的所有搜索词都须在可展示字段中匹配，大小写不敏感，例如 `forge rex sessions release workspace`。最后按开始时间倒序排列，再应用 `--limit` 截断。
