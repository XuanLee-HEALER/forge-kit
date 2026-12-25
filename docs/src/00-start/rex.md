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

`forge rex status --json` 报告 Rex 环境、CLI、API revision、Custom UI 与受管配置的健康状态，并探测问答 Action 当前能否使用（`ask_available`）。`forge doctor --json` 包含同类 Rex 信息。Rex 缺失本身不会导致 doctor 失败。状态检查不修改配置；遇到归属冲突需检查现有 Lua 配置，保留用户原有内容。

卸载原生集成时执行 `forge rex uninstall`，同样支持 `--config-dir` 和 `--no-reload`。卸载仅移除受管 Lua 内容，用户键位、其他配置及 CLI 工作流继续可用。

## 面板与任务导航

在 Rex 的 Action 面板中可以找到以下入口。操作作用域取自当前工作台和发起窗格。

| 面板 | Action | 用途 |
| --- | --- | --- |
| Forge: Approve Pending… | `forge_approve` | 选择并单独确认审批或允许的撤销动作 |
| Forge: Task Status & Gaps | `forge_task_status` | 查看活跃任务及 readiness 缺口，打开已存在的规格、评审文件或 Observatory |
| Forge: Open Observatory | `forge_open_observatory` | 打开当前工作台或指定任务的观测台 |
| Forge: Select Parent Task | `forge_select_parent` | 子任务流程中选择顶层 OPEN 或 HANDED_OFF 父任务 |

两个问答 Action `forge_ask_pick` 与 `forge_ask_input` 由 CLI 调用。程序化调用 Action 使用 `rex do <action_name> --args <json>`，从目标工作台发起。选择父任务后仍须重查资格、展示父任务简报，并在独立会话取得操作者对增量需求和范围的第二次确认，才能建短分支和子账。

Observatory 未登记、服务或目标文件不可用时，面板会报告缺失。可按[上手指南](quick-start.md)启动工作台观测台，再尝试打开目标。

## 普通问答

原生问答支持单选、多选、带自填选项的单选、文本输入和按顺序展示的多题向导。例如：

```sh
forge ask --json --title '选择验证环境' \
  --options '[{"label":"本地","description":"使用本机夹具"},{"label":"隔离","description":"使用独立检出"}]'
forge ask --json --title '补充验收条件' --placeholder '输入条件' --timeout 120
forge ask --json --questions '{"questions":[{"id":"env","header":"环境","question":"验证环境？","options":[{"label":"本地","description":"本机夹具"},{"label":"隔离","description":"独立检出"}]},{"id":"note","question":"补充条件？"}]}'
```

单题 `--multiple` 启用多选，`--allow-other` 允许自填，两者互斥。向导按题使用 `multiple`、`allow_other`。完整调用参数见 `forge ask --help`。

JSON 的 `status` 为 `answered` 时才代表全部问题回答完成。`answers` 按题 ID 映射，`kind` 分别为 `option`、`options`、`other` 或 `text`。`cancelled`、`timeout`、`no_client`、`unsupported`、`busy`、`failed` 均为未完成状态，向导保留已回答题和 `interrupted_question_id`。取消或超时后先检查用户意图；没有客户端、API 不兼容或加载失败时可改回原问答工具或单独文本提问。并行弹窗占用时先结束已有互动。只在 Rex 上下文且已证实托管问答能力可用时，Guard 才引导 `request_user_input` 与 `request_user_input_async` 改用 `forge ask`。

## 人工批准与恢复

`forge rex pending`（加 `--json` 可供程序读取）列出当前工作台可确认的规格及待审批单，单独列出允许撤销的授权。面板先选择条目，再展示具体目标、摘要、版本、范围、风险、影响和时效。Mac 或 iOS 操作者必须明确确认具体动作；Review Waiver 展示原风险等级及重议条件，Baseline Waiver 展示绑定失败证据与豁免范围。两者仍须人工裁决。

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

等待问答显示 question 状态；审批准备、Guard 阻断和评审熔断显示 permission 状态。Rex 根据客户端设置呈现系统通知、Dock 角标、声音及 Tab 图标。回答后或收到输入时刷新状态。普通终端、非 TTY 与 CI 跳过 OSC 通知，JSON 输出仍可直接解析。

根 Codex SessionStart 为会话分配 `<workbench-slug>-<MMDD>-<NN>` 编号，同一会话恢复或上下文压缩时复用原编号。Rex 环境中尽力重命名发起 pane，只有能确认 window 仅含一个 pane 时才同时重命名 window。改名失败不阻止会话开始。记录保存在 `$XDG_DATA_HOME/forge-kit/sessions.jsonl`（未设置时为 `~/.local/share/forge-kit/sessions.jsonl`）的私有目录中，无需修改 `~/.codex`。

查询会话可按日期、目录、关键词和数量筛选：

```sh
forge rex sessions --days 7 --limit 20
forge rex sessions --dir /path/to/workspace --json
forge rex sessions release
```

结果按开始时间倒序展示 NAME、STARTED、DIR、SESSION、FORGE_TASK、AUDIT、TOKENS。关联来自实际工作台账本及 `.workbench/audit/*/summary.json`，缺少任务、归档或会话用量证据时保留该会话并标明缺失。
