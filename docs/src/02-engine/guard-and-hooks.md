# Guard 物理保险丝与 Hook 被动采集

一条 Shell 调用可以先切换目录，再暂存文件，最后创建提交。事前要判断这些动作会影响谁的文件，
事后要判断工具结果能否证明某个任务形成了新提交。两次判断使用同一套 Shell 语法，
所需证据却不同。事前遇到无法确定的写入目标时应拒绝执行，事后遇到无法归属的结果时应留空。

v0.13.33 把这两种判断接在不同的 Hook 上。Guard 执行高风险动作的本地保护，
账本 Hook 在可证实时追加事件。完整的交付条件由对应的账本和交付命令核对，
外部访问权限与受保护分支策略由部署方和远端平台执行。

条件中的 `if [ -f foo ]; then echo ok; fi` 使用字面命令 `[`。只有具备成员和合法结束符的字符类才产生路径展开。
动态命令名如 `echo[1]` 仍拒绝。条件、分支、嵌套命令与重定向写目标逐一检查。

## 五类 Hook 在哪里介入

```mermaid
flowchart TD
    Call["工具调用请求"] --> Before["PreToolUse"]
    Before --> Deny["返回拒绝判定"]
    Before --> Tool["工具执行"]
    Tool --> After["PostToolUse"]
    After --> Evidence["归属证据并写账"]
    Start["SessionStart"] --> Memory["返回任务摘要"]
    Compact["PostCompact"] --> Rules["重注入规则和任务摘要"]
    Prompt["UserPromptSubmit"] --> Approval["识别操作者指令"]
```

| 事件 | 入口 | 可以产生的结果 |
| --- | --- | --- |
| `PreToolUse` | `forge guard` | 读取工具输入与适用策略，命中保护时返回拒绝 |
| `PostToolUse` | `forge ledger-hook` | 从已返回的工具结果提取提交或 PR 证据，并在归属明确时写账 |
| `SessionStart` | `forge ledger-hook` | 补充聚焦任务记忆，`source=compact` 时通过 `hookSpecificOutput.additionalContext` 恢复规则、应急状态和任务记忆 |
| `PostCompact` | `forge ledger-hook` | 通过 `systemMessage` 恢复规则、应急态和任务记忆，沿用独立事件的预算 |
| `UserPromptSubmit` | `forge ledger-hook` | 从主会话用户的整句指令识别 Runbook、快轨和豁免等人工批准，处理支持的撤销指令 |

安装资产为五类事件各配置了 10 秒命令超时。Guard 的策略检查另有 7 秒预算，
内部 Git 子进程也受截止时间约束。输入 JSON 无效、Shell 解析失败、写入目标无法确定、
策略检查抛出异常或耗尽预算时，Guard 返回拒绝。对被动 Hook，解析或记账异常写诊断，
原本的工具结果和会话仍可继续使用。

PreToolUse 对直接向本工作台 `.workbench/runs/` 内创建检出或工作树的 `git clone`、`git worktree add` 返回拒绝，根据实际创建路径识别相对、绝对路径、Git `-C` 和物理目录边界。仅来源或相似目录名包含 runs 不触发此规则。改用 /tmp 或 `forge verify --isolated`，仅将日志、报告拷回任务运行目录。普通报告写入、外部创建目标沿用既有权限检查。

`UserPromptSubmit` 和 `SessionStart` 还会用主会话的 `session_id` 选择关联终态任务，
在候选数量、16 MiB 同步上限和 450 ms 外层时限内尝试封口已有且带回合边界告警的 `partial` 审计归档。
预计超出读取预算或短时限耗尽时，Hook 将候选交给同一发行包的后台 CLI。
真实结束记录齐备才重新核算。同步刷新和移交均保留原 Hook 输出和决策，异常沿用脱敏 Hook 诊断。

批准来自用户提示的结构化输入。Hook 要求会话标识，带有子代理标识或类型的提示直接略过。
待审的 `bw-`、`rw-` 或 `ft-` 编号出现在混杂文字、多行消息或 XML/JSON 问答包装中时，
Hook 提示在聊天框单独发送一行 `批准 <id>` 或 `快轨批准 <id>`，原状态不变。
豁免和快轨的单行检查在去掉首尾空白前执行，覆盖 CR、LF、垂直制表符、换页符、U+0085、U+2028 和 U+2029。
禁止使用 `request_user_input` 或 `request_user_input_async` 收集 Forge 审批短语。正式批准仍须匹配相应的整句语法，
并通过批准对象自己的会话、状态及有效期检查。

## Rex 通知与人工批准的边界

Guard 的自动拒绝通过 Hook 返回给 Agent，表示工具当前不可执行；它不会发出 Rex 的等待人工许可通知。
一个真正待人工批准的 Forge 对象依旧需要绑定主会话与版本的有效提示见证；终端状态通知本身没有授权能力。

共享的 `codex app-server --managed-daemon` 可承载多个会话。继承环境中的 `REX_BLOCK` 只能提供候选 pane 标识，
通知目标还需独立核对本地 Rex 会话、Unix peer UID、终端进程和稳定祖先关系，不能跨共享 daemon 将一条调用归属到其他 pane。
祖先不确定时保持保守；直接终端调用仍能在归属验证后收到状态。解析进程时保留真实 argv 边界，
避免把参数内的空格或文字误判为 daemon 选项。问答与通知使用不同路由：
`FORGE_REX_ASK=off`、`0` 或 `false` 停用 Rex 原生问题探测，保留环境与安装事实及工具问答回退，不解除 Guard、批准或会话约束。
相关实现见 `src/rex/process-identity.ts`、`codex-argv.ts`、`notify-target.ts`、`prompt-binding.ts` 与 `core/rex/forge_kit.lua`。

根会话登记使用独立的 SessionStart 目标选择路径。共享 daemon 下仅对通过归属和存活占用检查的多个候选采集状态证据，在锁内复核候选集合后按邻近活跃状态、未命名标签、启动时间的顺序确定唯一目标。状态不明或活跃冲突时保留无绑定的会话记录，compact 不做多候选推断。写入前及改名前仍须复验目标。详见 [Rex 会话登记](../00-start/rex.md#共享-daemon-下的会话登记与改名)。

## 压缩恢复预算

`SessionStart` 在 `source=compact` 时，`hookSpecificOutput.additionalContext` 最多 4,500 个 UTF-8 字节，计入标题、分隔符和重读提示。优先安排 Break-Glass 应急提示、`[Workbench Post-Compact Rules]`，为聚焦记忆的核心状态、最近决定、过期接力短提示和可读的 `AGENTS.local.md` 规则或重读提示留空间。各段在 UTF-8 字符边界裁剪，标示省略的细节。普通启动沿用 4,096 字节聚焦记忆预算。独立 `PostCompact` 沿用 16,384 字节的本地规则预算。

本地规则经文件身份与路径检查后安全读取，先脱敏，再取首个顺序正确的完整标记对之间的正文。

```markdown
<!-- forge:compact-start -->
继续前先核对目标 repo 的部署环境。
<!-- forge:compact-end -->
```

无完整标记对时按余量取文件前段，附“按需重读 AGENTS.local.md 全文”。无法安全读取时跳过本地规则。空间不足时从账本读取完整任务记忆，按需打开规则文件的相关段落。

`forge doctor .` 使用同一安全读取和选段规则估算用量，计入核心规则、标题等格式开销和 1,024 字节基础记忆预留。估算达到 4,050 字节，或原文件超过 2,000 字节且缺少完整标记对时发出 `[WARN]`，列出原文件和估算字节数以及 4,500 字节上限。可以添加成对标记或精简规则。诊断只提供建议，最终 Hook 输出按实测字节数限长。

## 从 Shell 文本到实际目标

`sh-syntax/sync` 将文本解析为 Bash AST。引号中的符号由词节点表达，
管道、条件链和重定向由各自的语法节点表达。Guard 从树上提取命令及其包装器、参数、
工作目录候选、读写重定向和可辨认的标准输入来源。

```mermaid
flowchart TD
    Shell["Shell 文本"] --> AST["Bash AST"]
    AST --> Shape["命令与重定向结构"]
    Shape --> Calls["Guard 的调用视图"]
    Shape --> Receipt["采证使用的命令链"]
    Calls --> Paths["目录与写入目标"]
    Calls --> Input["管道与连接参数"]
    Paths --> Policy["匹配保护与批准范围"]
    Input --> Policy
    Receipt --> Match["核对实际 repo 与结果"]
```

Guard 会走访管道两端、子 Shell 和命令替换。它识别可静态展开的包装命令与嵌套脚本，
并保留变量展开、动态命令名和连接参数的不确定性。管道还会标明上游命令是否可辨认，
供数据库规则区分可读的文字输入和来源未知的输入。

目录随语法结构变化。例如从已知目录执行 `cd service && git status` 时，
右侧调用沿用左侧成功切换后的目录。分支可能产生多个目录候选，
子 Shell 的目录变化通常留在该作用域。动态 `cd` 或有效目录无法确定时，后续相对写入会触发拒绝。
对已识别的删除命令，缺少明确的起始目录时还会用未知目录重新检查，
避免用 Hook 进程的工作目录为相对操作补出一个目标。

文件编辑工具的路径元数据和已识别的 Shell 写操作汇入写入目标检查。
这包括重定向、移动和删除、原地编辑、可识别的 SQLite 写入，以及部分直接内联解释器写法。
路径核对会处理已存在的符号链接前缀。删除目录还要核对它是否覆盖锁内文件。
Guard 从 tar 的参数识别提取模式和标准输出选项，组合短选项中的 `O` 与 `--to-stdout` 等效。
读取选项时消费 `-f`、`-C` 等选项的值，`--` 后的参数按文件操作数处理。
显式提取到标准输出且无 `--to-command` 时，跳过提取目录检查。
普通解包、提取到命令、创建归档和 Shell 文件重定向继续检查各自的写入目标。
这套分析依赖 Hook 输入、Shell 支持范围及受检命令的语义，操作系统权限仍需在部署侧实施。

事后采证走更窄的命令链。它支持明确的静态 `cd`、符合条件的 `&&` 前置 Git 操作、
以及提交后的有限只读尾句。管道、后台任务、无法归属的动态参数或不明确的复合结果
会让候选证据被略过。这样，一个整条命令的退出码就只用于可以解释其归属的结果。

## 本地策略保护哪些动作

| 保护对象 | 判定依据 | 命中后的边界 |
| --- | --- | --- |
| 共享工作树 | 共享工作树策略及 Git 子命令、选项 | 禁止写入型 `stash`、`restore`、`reset`、强制 `clean`、带 `--` 的 `checkout`、修订提交和大范围暂存。只读的 `stash list`、`stash show` 可用 |
| 远端分支 | 推送的实际目标 ref 与受保护分支配置 | 禁止直接推送受保护分支，并拦截强制推送和强制 refspec |
| 生产或已登记标签 | 标签规则、登记记录、repo、当前会话与提交 | 要求可核对的批准和独立的单目标推送。合并后标签还按登记计划核对目标状态 |
| 账本与策略 | 写入目标、账本防篡改开关、命令调用方式 | 保护交付策略文件。启用账本防篡改时，拒绝直接写账本目录及从 Shell 手动调用采证 Hook |
| 冻结规格与测试 | 活动锁、修订范围、repo 挂载、工作树和测试匹配式 | 禁止改写锁内规格、锁定测试或移除覆盖它们的目录 |
| 子任务交付 | 会话绑定，或已登记 checkout 与分支对应的子任务身份 | 限制向主分支推送或合并、受限 PR 写入及可识别的生产交付。Forge 交付调用还要验证授权范围 |
| 生产数据库 | 配置的主机、SQL 来源、客户端参数与有效连接设置 | 拦截识别出的生产写操作，对拟放行的文件迁移核对批准 |
| 敏感基础设施与 PR 模板 | 配置的拦截模式，或已配置 repo 的 PR 模板 | 处理敏感基础设施调用，并针对可定位的 PR 创建候选核对标题及正文章节等模板约束 |
| 提交主题 | 已登记 repo 的 `extensions.commit_policy` | 在执行 `git commit` 前核对主题正则和长度 |

一些规则需要把目标解析到语法之外。Git push 直接按 refspec 的远端目标分支判定保护规则，
不以本地来源分支名为准。宽范围、目标不明或带危险配置覆盖的推送
在适用规则下会被拒绝。生产及已登记标签的批准绑定 repo、标签和范围，
命令须单独运行，避免同一工具调用内的前置动作先改变标签指向。

冻结锁按账本当前周期生效。路径比较覆盖规格及其父目录，测试保护还会结合任务挂载和实际工作树。
锁检查使用一次只读账本事务读取一致快照，共享本次检查中的规格与锁读取，并保守筛选相关路径，以降低延迟。读取失败仍显式暴露，保护范围与失败语义保持一致；只读检查不迁移账本或写入状态。
需要变更时，经确认后先单独成功执行 `amend`，再修改获准范围内的文件。
把修订命令和编辑拼在一个工具调用里，Guard 会在修订登记前检查整条调用。

子任务身份可以跟随显式绑定的会话。未显式绑定时，Guard 还检查调用目录所在 checkout 与分支。
因此受限调用切换目录也可能继续适用子任务规则。
普通分支操作、获准的交付范围和父任务的生产权限，分别由实际动作和关系判定。

普通发版单的批准提示允许获批主会话核对绑定版本和必需检查后执行
`gh pr merge <pr> --merge --match-head-commit <head>`。Hook 本身不发起合并。
合并后仍要查询远端结果。推送后置标签时，Guard 用 `proveTagRange` 对照登记的基线和 PR 范围，
证明不足时拒绝推送。具体核对步骤见[交付与快轨](delivery-and-ship.md)。

生产数据库检查综合主机、连接设置，以及内联 SQL、文件或标准输入。
Guard 的 `prod_db_hosts` 保护独立于快轨策略。关闭快轨 SQL 动作限制 `forbid_db_rw`
或从 `forbidden_paths` 移除迁移目录，都不会解除这层保护。
能识别的只读语句按只读处理。文件迁移的批准要求命令形态、连接目标、
文件路径与 SHA-256 等证据匹配，流水线或来源不明的输入无法充当这个证明。
若配置要求提供生产数据库主机而清单为空，Guard 会拒绝已识别的数据库客户端调用和 HTTP 写命令。

默认 Kubernetes Guard 按实际调用识别操作和资源。权限探测如
`kubectl auth can-i get secret/app -n prod` 与常规状态检查可用。
直接读取或修改 Secret，以及 `--raw` 和 `port-forward` 受拦截。
复合命令中的每条独立调用仍会检查。实例可以提供自己的匹配式。

## 应急授权与全局锁

`forge guard break-glass prepare --reason <原因> [--ttl <分钟>]` 准备一张应急单，
TTL 可设为 1 到 60 分钟，默认 15 分钟。只有主会话人工整行 `进入应急模式 <bg-id>`
或 `enter break-glass <bg-id>` 可激活并开始计时。待激活的单可用 `撤销应急模式 <bg-id>` 撤销。

ACTIVE 时，全局暂停常规研发写入、验证和委派。注册 repo 与工作树受写保护，实际位于运行目录
或 `/tmp` 的临时脚本可写。账本始终受保护。只有绑定的主会话在有效期内获得普通运维约束的豁免。
过期后全局锁仍然持续，直到 `forge guard break-glass exit <bg-id> --summary <结果>` 结账。
`status` 展示当前状态，`list` 查询历史与脱敏命令轨迹。应急过程遵循单轨执行纪律。

### 应急 JSON 输出

`forge guard break-glass status --json` 返回 `{"current":null}`，或在 `current` 中返回一条 `PREPARED` 或 `ACTIVE` 的记录。例如，待激活的单返回以下结果。

```json
{
  "current": {
    "break_glass_id": "bg-0115-abcd",
    "reason": "核对服务状态",
    "status": "PREPARED",
    "session_id": null,
    "ttl_minutes": 15,
    "prepared_at": "2026-01-15T08:00:00.000Z",
    "activated_at": null,
    "expires_at": null,
    "exited_at": null,
    "exit_summary": null,
    "expired": false
  }
}
```

`forge guard break-glass list --json` 返回 `{"records":[]}`，或在 `records` 中按开单从新到旧返回记录。每条记录还包含 `commands` 数组，无轨迹时为空。以下是一张到期待结账的单。

```json
{
  "records": [{
    "break_glass_id": "bg-0115-abcd",
    "reason": "核对服务状态",
    "status": "ACTIVE",
    "session_id": "example-session",
    "ttl_minutes": 15,
    "prepared_at": "2026-01-15T08:00:00.000Z",
    "activated_at": "2026-01-15T08:01:00.000Z",
    "expires_at": "2026-01-15T08:16:00.000Z",
    "exited_at": null,
    "exit_summary": null,
    "commands": [{
      "id": 1,
      "break_glass_id": "bg-0115-abcd",
      "session_id": "example-session",
      "tool_use_id": "example-tool-use",
      "command": "kubectl rollout status deployment/app --timeout=30s",
      "cwd": "/tmp/example",
      "ts": "2026-01-15T08:02:00.000Z",
      "returned_at": "2026-01-15T08:02:30.000Z",
      "exit_code": null
    }],
    "expired": true
  }]
}
```

- `status` 的值为 `PREPARED`、`ACTIVE`、`CLOSED` 或 `REVOKED`。时间使用 UTC ISO 8601 字符串。`prepared_at` 始终有值。激活后才填写 `session_id`、`activated_at` 和 `expires_at`，结账后才填写 `exited_at` 和 `exit_summary`，其余阶段对应字段为 `null`。
- 对 `ACTIVE` 单，当前时间达到或超过 `expires_at` 时，`expired` 为 `true`。此时应急豁免失效，全局锁持续到结账。其他状态下为 `false`。
- `commands` 按提交顺序返回，`command` 和 `cwd` 已脱敏。`ts` 是轨迹登记时间。`tool_use_id` 缺失时为 `null`，`returned_at` 在结果尚未登记时为 `null`，`exit_code: null` 表示退出码未知。

命令失败时，按错误提示修正参数后重试。若提示已有未结单，先查询 `status`，再由主会话撤销 `PREPARED` 单或用 `exit` 结账 `ACTIVE` 单。

## PostToolUse 快路径的实际成本

这里的快路径发生在启动 Hook 进程、读取调用 JSON、定位工作台和加载配置之后。
工具无 Shell 命令时，PostToolUse 会直接返回。Shell 事件具有有效的主会话身份且账本数据库文件存在时，
Hook 先打开 SQLite 查询应急绑定，命中时处理应急轨迹后返回。即使禁用研发账本，也会检查应急绑定。
研发采证在账本启用且有登记 repo 时才进行分类，分类无候选时跳过研发采证的数据库操作。
对有退出码的 Shell 工具，分类仍可能解析 AST。它也可能在拿到工具结果后提取输出文本，
所以节约的是后续数据库和核验成本，进程启动、配置读取与分类仍有开销。

一旦有候选，Hook 才打开账本并解析 checkout，随后可能运行 Git 查询或访问 PR 平台。
Guard 有自己的策略路径，某些写入锁、子任务和标签检查也会读账。
因此一次工具调用有没有打开 SQLite，要分开看事前与事后的两个入口。

- **提交。** 对明确成功的 `git commit`，排除试运行和不安全的 repo 覆盖。
  按实际目录和 `-C` 定位 checkout，读取当时的 HEAD，并要求匹配唯一打开任务。
  分离 HEAD 时按当前提交及其父提交归属。可记录提交同时绑定完成该次归属所用的 SHA，
  带有尚未绑定 SHA 的活动豁免时，也会把观测到的 SHA 绑定到豁免。
- **PR。** 对可解析的 `gh pr create` 或 `gh pr new`，成功候选需要输出中的独立 PR URL 行。
  支持的附件部分上传失败也可形成成功候选，前提是已有该 URL，且输出没有表示 PR 已存在。
  显式 repo 目标和 URL 都要与 `origin` 的主机、所有者、repo 名一致。
  若指定 `--head`，先解析目标本地分支，并拒绝与已有本地远端跟踪 ref 冲突的 SHA。
  最后通过 `gh pr view` 检查同 repo PR 的状态、头分支和精确头提交，再写入 PR 回执。

这两类记录都以唯一任务归属为前提。工具调用 ID 可用于去重。
PR 查询失败、存在多个候选任务或无法读取可信结果时，缺失的是采证记录。
如果后续节点需要该证据，应当用该节点支持的入口核验并登记实际结果。

## 失效时从哪里排查

事前拒绝应先看具体命中的策略与目标。若报工作目录或写入目标不明，
把命令缩到单独一步并使用明确的绝对字面路径，就能缩小要核对的范围。
若理由是授权或锁，检查批准绑定、账本状态和当前目标是否一致。
较早的审批、已有记录或相似命令都可能绑定到不同的版本或对象。

事后无记录时，先核对工具退出码、命令形态、登记 repo、任务匹配及 PR 远端事实。
Hook 异常可查 `.workbench/ledger/hook-errors.log`。正常略过的候选可能没有异常日志。
既有采证记录仍要通过后续节点对当前 SHA 和交付目标的检查。

## 提交主题策略

实例配置 `extensions.commit_policy` 后，PreToolUse Guard 对指定 repo 的主 checkout 和 linked worktree 执行相同检查。
当前命令目录、Git 全局 `-C` 和 `--git-dir` 决定目标。目标无法确定或超出范围时跳过本策略。
主会话和各类 Subagent 使用同一规则，`-n` 与 `--no-verify` 不影响判定。

`--help`、`-h`、`--dry-run`、`--short` 和 `--porcelain` 等帮助或只读调用可略过检查。
单独的 `--status` 仍需校验，沿用已有消息的 `--no-edit` 可略过检查。以 `Merge `、`Revert `、`fixup!` 或 `squash!` 开头的主题也可略过检查。
既有 Guard 限制继续生效。

使用字面量 `-m` 或 `-F <file>`。Guard 跳过空白行和以 `#` 开头的注释行，按顺序取首条有效文本行作为主题。
消息文件须在工作台根或目标 checkout 内，为可读取的常规文件，最多 256 KiB。相对路径从 Git 生效目录解析。
Shell 展开、stdin 和无法确定主题的写入会被拒绝。规则失败时，Guard 显示主题和各项违规，附上实例配置的 guidance。
配置见[实例扩展](../03-workbench/instance-and-sync.md#配置提交主题策略)。

## 代码路标

| 文件 | 阅读入口 |
| --- | --- |
| `core/.codex/hooks.json` | 五类事件的命令接线与超时 |
| `src/guard/evaluate.ts`、`src/guard/budget.ts` | 严格读取、策略顺序、检查预算和拒绝输出 |
| `src/command-analysis/shell-words.ts`、`shell-ast.ts`、`shell-segments.ts` | Bash AST、Guard 调用投影和采证语句筛选 |
| `src/guard/write-targets.ts`、`tamper.ts`、`spec-lock.ts` | 写入目标、账本与冻结路径保护 |
| `src/guard/git-gh.ts`、`child-task.ts`、`child-gh.ts` | 推送 ref、标签证明和子任务交付限制 |
| `src/guard/sql-http.ts`、`db-migration.ts`、`pr-template.ts` | 生产库检查、批准文件匹配和 PR 模板 |
| `src/guard/commit-policy.ts` | 提交主题提取、消息文件校验和拒绝反馈 |
| `src/hooks/classify.ts`、`src/ledger/delivery-plan/pr.ts` | 快路径、提交归属和 PR 远端核验 |
| `src/hooks/runbook-prompt.ts`、`post-compact.ts`、`memory-context.ts` | 用户提示指令解析、压缩补回与会话记忆 |
