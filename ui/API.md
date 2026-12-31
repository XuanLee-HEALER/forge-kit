# Forge Observatory 本地读取接口

从全局矩阵取得实例和任务标识，再逐层读取工作台、任务工作流及具体证据。服务只在本机 IPv4 回环地址监听，默认端口 4318。浏览器可使用 `127.0.0.1`、`localhost` 或 `forge.localhost`，请求的 Host 须带实际端口。直接 GET 可省略 Origin，带 Origin 时必须与地址栏的 HTTP 来源完全一致，包括主机别名和端口。

接口没有登录、令牌或逐用户鉴权。同一台机器上能访问该端口的其他进程也能读取已登记的工作台。只在可信本机运行，不要转发端口。文本经过脱敏，仍应把返回数据视为私有且不可信。用文本节点展示文件和事件。仅支持 GET，包括静态页面和事件流。读取不会执行 `forge verify` 阶段、批准、交付或修复。仅显式请求 `/verify-chain` 时执行当前任务的只读链校验。

## 从实例到任务

以下示例假设已经启动服务并登记过名为 demo 的工作台。请以实际返回的 ID 为准，每个路径段分别做 URL 编码。除事件流外，响应采用 JSON。

```sh
base=http://127.0.0.1:4318/api
curl -fsS "$base/health"
curl -fsS "$base/home"
curl -fsS "$base/instances/demo/workspace"
curl -fsS "$base/instances/demo/blueprint"
curl -fsS "$base/instances/demo/archived?limit=20&cursor=0"
task="$base/instances/demo/tasks/example"
curl -fsS "$task/workflow"
curl -fsS "$task/events?limit=10&type=TASK_OPENED"
curl -fsS "$task/artifacts"
curl -fsSG "$task/artifact" --data-urlencode scope=spec --data-urlencode path=ssot.md
curl -fsS "$task/verify-chain"
```

健康探测返回示例

```json
{"status":"running","pid":712,"host":"127.0.0.1","port":4318,"rss_bytes":55967744,"active_sse_clients":1,"instance_count":2}
```

- `/api/health` 提供进程号、监听地址、常驻内存字节数、客户端及实例计数。登记表不可读时实例数未知。
### 四层主资源

| 路径 | 响应 |
|---|---|
| `/api/home` | `instances` 包含登记状态、名称、版本、binding、health、active_tasks、archived_count、attention_count、freshness。health 提供 status、issue_count、top_issue、hooks_trusted、hooks_total、runs_bytes；活动任务有 nodes（spec、phase、review、verify、ship）、gap_count、open_blockers、updated_at 等。 |
| `/api/instances/{id}/workspace` | instance、health、blueprint 轻量摘要、attention、active_tasks、archived_count、freshness。活动任务含仓、阶段、父子关系与五节点。 |
| `/api/instances/{id}/blueprint` | repositories（verification 的 stages、profiles、required_profiles）、extensions（configured/default）、hooks_trust、issues、verification_hygiene、runs、freshness。 |
| `/api/instances/{id}/archived` | limit 默认为 20（范围 1–100），cursor 默认为 0（非负安全整数），q 搜索（去除首尾空白、ASCII 大写字母转小写、空值视为未提供，拒绝 NUL），status 取 CLOSED、CANCELLED、ABANDONED 或省略。返回 archived_tasks、total、next_cursor、freshness；next_cursor 为 null 时结束。 |
| `/api/instances/{id}/tasks/{taskId}/workflow` | task、parent、children、task_repos、readiness、spec、phase、review、verify、ship、gaps、freshness。展示冻结轮及漂移、阶段签收与转向、逐仓评审角色和各轮回执、最新及历史验证阶段、交付回执及缺口。 |

`/archived` 每行保留可空的 `closure` 字段。已关闭任务存在有效关账快照时，`closure.status` 为 `available`；快照缺失或不可用时，`closure` 仍为 null，并通过可选的 `closure_summary` 提供状态（`missing` 或 `unavailable`）、关账诊断及已保存的强关信息。两种对象均含 `status`、可空的 `captured_at`、`endpoint`、`force_reason` 及布尔值 `force_incomplete`。CANCELLED 和 ABANDONED 行返回 `closure: null`，省略 `closure_summary`。客户端按 `closure`、`closure_summary` 的顺序读取关账提示，旧响应可能只有 `closure`。旧 `/overview` 与任务详情中的 `closure` 保持原状态语义。

`workflow.verify` 的 `latest` 与 `history` 保留各轮的验证回执序号、版本和冻结轮。每轮的 `stages` 含实际阶段状态、耗时、尝试次数、继承来源（`reused_from_sha`、`reused_from_seq`）、直接阻塞阶段 `blocked_by`、`waiver_id` 与 `exit_code` 以及未继承诊断。阶段选择 `selection` 单列条件跳过及缩减的状态和原因、`duration_ms`、可核验的历史实跑来源 `prior_pass_sha` 与 `prior_pass_seq`。零耗时是有效值，缺失记录用 null 表示未知。

后台读模型可能先返回轻量数据，未知节点、计数和历史字段可为 null。每份投影附 `freshness`，其中 stale、refreshing、refreshed_at 表示是否陈旧、刷新中和最近完成时间。完整刷新由 `readmodel.updated` 通知，浏览器在可见域按需协调读取，保持服务器权威状态。全局 home 以每项的 binding 标记实例。

### 兼容资源

- `/api/instances` 每次读取当前登记，返回 `instances` 数组。预览进程只返回选中的根。每项包括 id、name、root、online、active_task_count、kit_version、unavailable_reason。缺根仍保留登记，未知值用 null 表示。ID 仅在当前登记绑定内有效，注销后不得继续复用该实例缓存。
- `/api/instances/{id}/overview` 返回 instance、doctor、attention、active_tasks、archived_tasks。doctor 的 scope 和 checked_at 指明配置与库可读性实际检查的范围和时间。命中缓存时保留该次检查的时间。完整验链需单独请求。attention 以 kind、id 标识待办，涉及单一任务时带 task_id。活动含 OPEN、HANDED_OFF，归档含库中保留的 CLOSED、CANCELLED、ABANDONED。ABANDONED 为非交付终态。待办中会隐藏唯一归属归档任务的未解决阻断、待批准快轨及待处理 runbook 和 release。共享或归属不明的待办继续显示。
- `/api/instances/{id}/tasks/{taskId}` 返回 task、task_repos、readiness、spec、assumptions、tech_stack、reviews、verification、approvals、delivery、milestones 和 stages。时间沿用账本 ISO 8601 字符串。用 repo、branch、head_sha、freeze_seq 对齐挂载、版本和冻结轮。readiness.attachments 中的 result 为当前门禁计算，无法核对时查看 reason。approvals 保留关联历史，包括强关遗留、已解决、已撤销和共享记录。历史里程碑仅作追溯。`verification` 中跨提交继承阶段返回 `reused: true`、`reused_from_sha` 和 `reused_from_seq`，状态为 `reused`；历史来源无法核验时为 `unverifiable`，来源 SHA 或序号字段若无有效值则分别省略。实跑通过、跳过及依赖阻断保留各自状态。
- 概览 `active_tasks[].stages` 和除 ABANDONED 以外的详情 `stages` 均按 `spec`、`review`、`verify`、`ship` 顺序返回四道门禁。每项包含 `id`、`state`、`missing` 和 `attachments`。`state` 可为 `unfrozen`、`in_progress`、`pass`、`fail` 或 `insufficient`。交付须有对应终点的有效回执。ABANDONED 详情返回 `stages: []` 和 `readiness: null`，省略 closure，保留历史评审、验证、交付、审批和里程碑记录（含 TASK_ABANDONED）。这些记录仅供追溯，废弃任务不产生关账就绪或交付结果。

实例列表的 `X-Forge-Binding` 响应头按 `instances` 的顺序提供逗号分隔的不透明绑定标识。实例资源的成功响应头提供该资源所属实例的单个标识。客户端应将标识与当前实例登记比对。登记失效或标识变化时丢弃旧快照并重查登记。HTTP 响应使用 `Cache-Control: no-store`。服务端通过有界读模型缓存管理刷新，客户端可在同一有效绑定内显示标记为陈旧的快照。撤销或改绑、任务失效时清除对应缓存，并隔离旧请求。

### 任务关系和取证进度

`GET /api/instances/{id}/overview` 的两组任务及详情的 `task` 含 `parent_task_id`，值为直接父任务 ID 字符串或 null。总览仍返回平铺数组，按更新时间降序、ID 升序排列。两组的每一行都有以下非负整数，计数范围跨两表，筛选不改变结果。

| 字段 | 计数对象 |
|---|---|
| child_count | 所有直接子任务，含已取消和已废弃任务。 |
| open_child_count | OPEN 或 HANDED_OFF 的直接子任务。 |
| pending_absorb_count | CLOSED 且有待处置仓或无仓待处置的直接子任务。每项最多计一次。 |

`GET /api/instances/{id}/tasks/{taskId}` 的根字段 `parent` 为含 task_id、title、status 的对象。没有父项或父项已不可见时为 null，后者仍保留已知父 ID。根字段 `children` 为直接子项数组，按创建时间和 ID 升序，无子项返回空数组。每项含 task_id、title、status、endpoint 字符串，created_at 和可空 closed_at 为账本 ISO 8601 时间。status 取 OPEN、HANDED_OFF、CLOSED、CANCELLED、ABANDONED。absorbed、discarded、pending 为已吸收、已丢弃、尚未处置的仓名字符串数组。处置匹配当前关闭序号和哈希，活动项的 pending 只表示在做范围。已废弃子任务无需成果处置。布尔 pending_without_repos 为 true 表示无仓关闭后仍待任务级处置。合法 v6 无父列，以上请求仍返回 200，父引用均为 null、子数组为空、计数为零，读取不升级账本。

两组总览行及详情根的 `evidence_summary` 含 review、verify、fat、overall 四个对象。详情根的 `attachment_evidence` 数组按 task_repos 返回每个挂载的 repo、branch 和同形的 evidence_summary。以仓和完整分支联合匹配，未挂载时数组为空。

| 字段 | 读取规则 |
|---|---|
| state | fresh 为当前绑定有效通过。stale 为曾通过但当前未确认通过。none 表示尚无通过，结合 latest_failure 区分未取证与仅失败。 |
| pass_count | 本任务该类历史通过回执数，非负整数，含当前通过。一次多阶段验证只计一次，整体失败不计。逐仓只计匹配挂载，任务级跨仓、跨轮保留，不累加子任务历史。 |
| latest_pass | 按任务事件 seq 最大值取最近通过，缺失为 null。包含 repo、branch、sha 字符串、事件时间 ts（ISO 8601）、可空冻结序号 freeze_seq 和可空评审角色 role。 |
| latest_failure | 最近未通过的同形对象，另含可空的脱敏摘要 summary，合并当前失败原因与回执说明，最长 320 个 UTF-16 代码单元，截断时以省略号结尾。无记录为 null。 |
| reason | 可空。different_head 表示提交变更，different_freeze 表示冻结轮变化，current_unverified 表示当前未核验，partial 表示部分仓或角色待补，failed 表示未通过，no_evidence 表示尚无证据。 |

当前状态沿用已核对的 HEAD、冻结轮和门禁。单项须全部适用挂载通过才为 fresh。overall 对三类回执按事件去重，当前判定仅要求适用的评审、验证和 FAT，且至少有可核对的挂载。归档卡不逐任务检查 Git，已有通过时显示历史和当前未核验，详情按实际门禁判定。证据进度不能替代 readiness 或交付回执。例如换提交后 `GET /api/instances/demo/tasks/build` 的评审摘要可为以下片段。

```json
{"state":"stale","reason":"different_head","pass_count":1,"latest_pass":{"repo":".","branch":"feat/build","sha":"0123456789abcdef0123456789abcdef01234567","ts":"2026-01-09T08:00:00.000Z","freeze_seq":3,"role":"quality"},"latest_failure":null}
```

## 任务子资源

下表路径均接在上述任务 URL 后。空列表表示没有对应记录，错误另行返回。

| 路径 | 请求与结果 |
|---|---|
| /events | 可选 q 为 SQLite FTS5 查询，type 精确匹配事件类型，条件取交集。limit 为 1 至 100，默认 50。首次省略 cursor，续页传上页 next_cursor（正整数 seq，不含该条），保持筛选条件不变。events 按任务内 seq 降序，含事件标识、时间、类型、来源、版本、链哈希及脱敏 payload。next_cursor 为 null 时结束。新事件从首页查询。 |
| /verify-chain | 只检查当前任务。成功执行返回 ok、checked_tasks、checked_events、errors。HTTP 200 且 ok 为 false 表示链校验未通过。应保留现场检查错误。脱敏后的事件正文不能用于重算原始哈希。 |
| /artifacts | 返回 spec、run 两组树节点，含相对 path、name、kind（file 或 directory）及目录 children。缺目录为空数组。 |
| /artifact | 必填 scope 为 spec 或 run，path 为该组树内的相对文件路径。安全文本返回 scope、path、text、truncated，最多 256 KiB，UTF-8 解码后脱敏。截断时在本机查看原文件。图片返回 scope、path、kind（image）、mime_type 和整数 size_bytes。 |
| /artifact-media | 使用同样的 scope 和 path。仅返回受支持图片的原始字节，带对应 Content-Type、X-Content-Type-Options: nosniff、Cache-Control: no-store 和当前 X-Forge-Binding。 |

两个文件入口每次都独立验证实例登记、任务归属和文件物理路径。参数必须各出现一次。缺失文件返回 404，路径穿越、链接、特殊文件或读取中路径身份变化返回 403。输入错误返回 400，非 GET 返回 405。失败通过 `error.code`、`error.message` 和 `error.retryable` 返回，响应省略文件内容及本机路径。

图片必须同时满足扩展名和对应文件头签名，最大 10 MiB（10,485,760 字节，含上限）。签名不匹配或媒体格式不支持返回 400 `unsupported_artifact`。图片超限返回 413 `artifact_too_large`。SVG 仅可按安全文本预览。媒体响应保留原文件字节，包含图中文字及嵌入元数据。服务端不做 OCR 或元数据清洗。

| 扩展名（不区分大小写） | Content-Type |
|---|---|
| png | image/png |
| jpg、jpeg | image/jpeg |
| webp | image/webp |
| gif | image/gif |
| avif | image/avif |
| bmp | image/bmp |
| ico | image/x-icon |

### Markdown 文本预览

`/artifact` 仅在成功预览 `.md` 或 `.markdown` 文本（扩展名不区分大小写）时可附带 `markdown` 节点数组。投影使用脱敏及截断后的 `text`，该字段仍提供同一份原文，可用于原文视图。解析失败或结构超过预算时省略 `markdown`。字段缺失或结构无效时按纯文本展示 `text`。空数组是有效的空投影。

`markdown` 与各层 `children` 都是按显示顺序排列的节点数组。节点为纯文本字符串或以下元组，类型定义见 [nodes.ts](../src/ui/markdown/nodes.ts)。

| 元组 | 允许值 |
|---|---|
| `[tag, children]` | `tag` 为 `p`、`em`、`strong`、`del`、`blockquote`、`ul`、`table`、`thead`、`tbody` 或 `tr`。 |
| `["h", level, children]` | `level` 为 1 至 6 的整数。 |
| `["ol", start, children]` | `start` 为非负安全整数。 |
| `["li", checked, children]` | `checked` 为布尔值时显示禁用的任务复选框，为 `null` 时显示普通列表项。 |
| `[tag, align, children]` | `tag` 为 `th` 或 `td`，`align` 为 `left`、`center`、`right` 或 `null`。 |
| `["a", href, children]` | `href` 为经校验的 `#` 片段或规范化的 `http://`、`https://`、`mailto:` 地址。 |
| `[tag, text]` | `tag` 为 `code` 或 `pre`，`text` 为字符串。 |
| `[tag]` | `tag` 为 `hr` 或 `br`。 |

按白名单渲染结构，将字符串作为文本展示。HTML 保留为文本，图片仅保留替代文本，不安全链接仅保留标签内容。

```sh
curl -fsSG "$task/artifact" --data-urlencode scope=spec --data-urlencode path=ssot.md
```

```json
{
  "scope": "spec",
  "path": "ssot.md",
  "text": "# Build\n",
  "truncated": false,
  "markdown": [["h", 1, ["Build"]]]
}
```

## 从变更目录查看单文件差异

先请求 `GET /api/instances/{id}/tasks/{taskId}/changes`。用户选中文件后，向同任务的 `GET /api/instances/{id}/tasks/{taskId}/diff` 传入相同的仓和范围，另带目录返回的 `path`。以下示例假设任务挂载根仓且变更包含 src/index.ts。

```sh
curl -fsSG "$task/changes" --data-urlencode repo=. --data-urlencode mode=range
curl -fsSG "$task/diff" --data-urlencode repo=. --data-urlencode mode=range --data-urlencode path=src/index.ts
```

| 参数 | 选择规则 |
|---|---|
| repo | 省略时选首个挂载仓。使用 repos 返回的规范名称，根仓为点号。 |
| mode=range | 默认，比较任务 base_sha 与 head_sha 指向的树。活动任务未记录 head 时解析挂载分支。 |
| mode=commit | 另传 commit，取 commits 中的完整 SHA。比较第一父与该提交，根提交与空树比较。 |
| mode=working | 当前绑定工作树内已跟踪文件相对 HEAD 的净变化，包括暂存与未暂存，不含未跟踪文件。先检查 working_available。 |
| path | 仅 /diff 必填，精确使用 files 中的相对路径。重命名选新名。不要传绝对路径、上级目录、路径模式或任意修订式。 |

`/changes` 返回 task_id、repos（repo、branch）、selected、commits（sha、title）、files、totals、available 和 warnings。selected 标明 repo、branch、base_sha、head_sha、mode、commit、working_available 及工作区不可用原因 working_unavailable_reason，无挂载时为空。每个文件有 path、old_path、status（A/M/D/R/C/T/U）、added、deleted、binary、locked_test 和 restricted_path。新旧路径任一匹配冻结测试或快轨禁区即显示相应徽标。totals 的 files 包括二进制文件，added 与 deleted 只累加可计行数，不可计的文件行数为 null。

`/diff` 返回 repo、mode、base_sha、head_sha、commit、path、old_path、status、binary、added、deleted、truncated、hunks、available 和 warnings。片段包含 old_start、old_count、new_start、new_count 和 lines。行以 type（context、delete、add、no-newline）、old_line、new_line、text 表示，缺侧行号为 null。Unified 按原顺序展示，Split 将相邻删增块分列。二进制不返回原始字节。为识别跨行敏感内容，按完整上下文读取并脱敏，最终展示变更前后各三行。完整补丁超过 200 KiB 或显示行数超过 5,000 时省略正文并标记 truncated。仅不可变提交的脱敏补丁使用进程内缓存（至多 64 项、8 MiB），工作区每次重读。工作区比较使用临时的已跟踪文件快照，输入上限 128 MiB，准备时间上限 4 秒。无法安全隔离过滤器、检出或属性时返回不可用原因。

每次读取均检查任务归属。无权访问的仓、提交或文件返回 400 或 404。检出或对象在本地不可用时检查 available 和 warnings，恢复后手动刷新。不要将读取失败解释为没有改动。

浅仓的提交目录为空，warnings 会说明提交历史不可用。单提交清单和补丁返回 `available: false`。固定树和绑定工作区仍可在所需输入可验证时比较。

## 成本与返工

实例导航中的成本与返工页面可直接打开或刷新 `/w/:instanceId/cost`。下列示例沿用 demo 实例和任务。

```sh
curl -fsS "$base/instances/demo/cost?days=7"
curl -fsS "$task/cost"
```

- `GET /api/instances/{id}/cost` 按任务创建时间筛选，days 默认 30，支持 CLI 日期范围内的正整数或 all。页面提供 7、30、90 天和全部。每一天按 24 小时计算，all 的 since_at 为 null。无效窗口返回 400。
- 结果与同一截止时点的 `forge ledger cost --json` 共用汇总和估价。除 days 回显外，UI 从同一去重结果补充 by_model。usage、average_usage、average_usage_denominators、by_role、by_stage、role_shares、stage_shares、rework_top、estimated_cost、coverage、since_at 和 warnings 保留 CLI 口径。点击返工排行进入 `/w/:instanceId/tasks/:taskId`。
- `GET /api/instances/{id}/tasks/{taskId}/cost` 不接受窗口参数。与 `forge ledger cost <taskId> --json` 采用同一统计口径。该 HTTP 响应省略 `usage_entries`，保留会话摘要、用量、估价、角色、阶段、模型、覆盖、警告及 rework 分项。review_records 和 review_rounds 分别为评审记录数和轮数。review_rounds 为 null 时表示轮数未知。检查 shared_session 与 overlapping_tasks。顶层估价沿用 estimated_cost，省略顶层 estimated_cost_usd。原顶层字段仅描述自身。
- 以 coverage.readable_summaries 和 matched_tasks 判断覆盖。未归档的已知任务计入 missing_summaries，损坏摘要计入 damaged_summaries。用量缺失、无法去重或缺价时查看 warnings，estimated_cost 为 null 时不能按零美元展示。比例缺少有效分母时不画占比条。

### 父子成本

v7 顶层任务的成本响应另含 `rollup`，即使没有直接子任务也返回 children 空数组。v6 和子任务省略该对象。无须额外请求或日期参数。

- parent 为父自身，children 按关系顺序列出全部直接子任务，含已取消、已废弃、丢弃和仍在进行的任务。每行含 task_id、title、status、audit_status、usage、estimated_cost_usd、billing_usage_incomplete 和 rework。父项提示并入 rollup.warnings，子行各有 warnings。audit_status 取 complete、partial、no_rollout（无会话记录）、live（活动且无摘要）、missing（非活动且缺摘要）或 damaged。子行另有 absorption_status，内含与详情相同的 absorbed、discarded、pending 和对应 pending_without_repos 的布尔 pending_close。
- total.child_count 是直接子项总数，covered_child_count 是其中可读审计摘要数，均为非负整数。可读不保证计费完整。total 的 usage、estimated_cost_usd 和 by_role、by_stage、by_model 按 CLI 对共享会话可识别增量去重。禁止将父子行直接相加。分桶为标签到用量的映射，无法归属的分组或脱敏碰撞的桶可为 null。total.rework 逐任务合计可读摘要的返工分项。
- usage 为 Token 计数及 cache_hit_rate（0 到 1 的比率），estimated_cost_usd 为非负美元数。布尔 billing_usage_incomplete 标明计费用量不完整。usage、估价、rework 或其分项缺失时保留 null，真实零值保留 0。查看 rollup.warnings 及逐行 warnings 脱敏字符串数组定位缺价、覆盖缺口、重叠或无法去重。所有文本和标签均沿用响应脱敏。
- 例如 `GET /api/instances/demo/tasks/build/cost` 返回的 total 若含 `{"child_count":2,"covered_child_count":1,"billing_usage_incomplete":true,"estimated_cost_usd":null}`，应展示覆盖 1 / 2、估价未知，并保留可用明细。

## 会话与转录

先在当前任务列出会话，再将返回的 `session_id` 作为单独的路径段编码。以下示例沿用上面的 `task`，用列表中的实际 ID 替换 `example-session`。

```sh
curl -fsS "$task/sessions"
transcript="$task/sessions/example-session/transcript"
curl -fsSG "$transcript" --data-urlencode kind=errors --data-urlencode limit=10
curl -fsSG "$transcript" --data-urlencode view=raw --data-urlencode q=build
```

### GET /sessions

返回 `{ task_id, source, sessions, warnings }`。来源 live 表示活动索引，archive 表示归档摘要，mixed 表示两者共同提供数据。列表缺失或不完整时检查 warnings。已关闭、取消或废弃的任务只读静态摘要，打开指定会话后才查找转录。新建或重建的 v1 摘要逐会话记录 parent_session_id、turns 和 encrypted_count。明确为 null 的父 ID 表示没有可证父边，重叠时统计仍可能被遮蔽。历史摘要缺少父关系时按未知层级展示，不能按角色猜测父会话。

| 节点字段 | 解释 |
|---|---|
| session_id、parent_session_id | 当前会话和可确认的父会话。根或父未知时父 ID 为 null。 |
| role、model、effort、status | 角色、模型、推理强度。状态为 running、completed、aborted、archived 或 unknown。 |
| started_at、ended_at、duration_ms | 起止时间和毫秒时长，缺失值为 null。 |
| turns、tool_calls、encrypted_count | 轮次、工具调用次数、加密记录数。未知计数为 null。 |
| usage | uncached_input_tokens、cached_input_tokens、output_tokens、total_tokens 和 cache_hit_rate。命中率为缓存输入占总输入的比例，分母无效时为 null。 |
| transcript_available | true 表示可读，false 表示已知不可读，null 表示尚未探测。 |

### GET /sessions/{sessionId}/transcript

每次读取重新核验任务归属。无关和不存在的会话均返回 404。共享会话仅展示本任务时间窗内可确认归属的记录。两种视图均脱敏，密文只保留提示或计数。Raw 不提供原文件下载。

| 参数 | 取值 |
|---|---|
| view | structured（默认）或 raw。 |
| kind | 仅 structured。all（默认）、messages、tools、errors。异常包括失败工具及异常或中止生命周期记录。 |
| q | 可选，最多 512 个 UTF-8 字节。对脱敏内容做不区分大小写的子串匹配。 |
| limit | 每页 1 至 100 条，默认 30。受响应字节限制，一页可能提前结束。 |
| cursor | 首页省略。续页原样传回上一页 next_cursor，保持实例、任务、会话及查询参数不变。 |

两种视图都按源顺序返回 `items`，`next_cursor` 为 null 表示结束。客户端保存各页起点用于回退。追加的内容从首页刷新获取。文件替换、授权变化或服务重启后如收到 400 `transcript_cursor_invalid`，清空游标并重取首页。已授权会话的文件暂不可用时返回 404 `transcript_unavailable`，可在文件恢复后重试。

- structured 另有 `total_encrypted` 和 `warnings`。每项带 line、turn_index、ts、kind 和 truncated。kind 为 user_message、agent_message、tool_call 或 lifecycle。消息见 text，工具详情见 tool_name、arguments、output 和 failed。工具调用或助手消息可带正整数 `reasoning_count`，表示同轮次、同一连续授权区间内归属到该项的加密源记录数。归属先于筛选和分页确定，`total_encrypted` 统计整个授权快照，包括未能归属的记录。加密记录不单独占用页限。
- raw 每项带 line、ts、type、payload 和 truncated。加密记录的 payload 固定为 `[Encrypted content omitted]`。payload 仍须作为不可信数据展示。
- 单字段最多 8 KiB，单项序列化最多 24 KiB，响应最多 1 MiB。超限内容标记 `truncated: true`。过长或过深的记录可能只保留安全提示。不可安全归属的记录不展示。

仅 structured 中含 `text` 的 `agent_message` 可附带 `markdown`，编码和空数组语义同 [Markdown 文本预览](#markdown-文本预览)。节点从同一份脱敏及截断后的 `text` 派生，搜索仍匹配既有字段。解析失败或节点超出单项预算时省略 `markdown`，原 `text` 照常返回。字段缺失或结构无效时按纯文本展示 `text`。结构计入单项和整页的字节预算，页面条数可能少于 `limit`，仍按 `next_cursor` 续页。

```sh
curl -fsSG "$transcript" --data-urlencode kind=messages
```

```json
{
  "items": [{
    "line": 8,
    "turn_index": 1,
    "ts": "2026-01-09T08:00:00.000Z",
    "kind": "agent_message",
    "text": "**Build passed**",
    "truncated": false,
    "markdown": [["p", [["strong", ["Build passed"]]]]]
  }],
  "next_cursor": null,
  "total_encrypted": 0,
  "warnings": []
}
```

结构化归属以源顺序和可显示项判断连续性。仅 Raw 可见的用量等辅助记录保持连续。用户消息、可见生命周期、轮次边界及授权区间切换截断连续计数。轮次或快照末尾没有归属的记录只计入 `total_encrypted`。后续追加可归属的结果时，刷新首页重新计算。

## 持续观察

```sh
curl -N 'http://127.0.0.1:4318/api/events?instance=demo'
curl -N 'http://127.0.0.1:4318/api/events?instance=demo&task=example'
```

省略 instance 订阅全局事件，覆盖已登记实例的账本与读模型变化。实例及任务范围订阅仍可单独使用。每个 SSE 通知有事件名、流内 ID 和 JSON data。ID 为不透明字符串，重连用 Last-Event-ID 请求续传，不能用作原始事件分页游标。

| 事件名 | 接收方操作 |
|---|---|
| registry.updated | 重新同步当前范围。注销或改绑时丢弃旧数据与失效订阅。 |
| readmodel.updated | 依据 instance_id、resource、可选 task_id 与 refreshed_at 对照当前路径新鲜度，协调完整投影读取。 |
| ledger.milestone | 依据 instance_id、task_id 刷新任务及总览。seq、event_type、status、ts 指示变更。v7 的 parent_task_id 为可空直接父 ID，v6 可省略。关联子项变化时刷新父详情与已打开的成本，父项变化时刷新子详情。 |
| approval.changed | 按 instance_id、kind、id 及可空 task_id 刷新审批状态 status。 |
| instance.health | 按 instance_id、available、reason 显示异常或重新取数。 |
| session.activity | 仅带 instance 和 task 的订阅接收对应任务的会话里程碑。刷新会话树和当前已打开的转录。 |
| snapshot.required | 按 instance_id 重取当前可见数据。reason 说明重建快照的原因。 |

会话发现、轮次开始或结束、工具调用和用量变化按实例、任务、会话约 1.5 秒合并。会话帧仅含 instance_id、task_id、session_id、parent_session_id、role、model、effort、phase、tool_calls、last_activity_at，不发送正文或工具数据。任务终态或最后一个相关订阅断开时停止对应的 Codex 观察。

账本通知按约 200 毫秒防抖，可能合并或重复。重启、游标失效或断开期间未持续观察时重新取快照。需要完整账本历史时使用任务的 /events。关闭最后一个订阅后不再后台跟踪变化。

## 异常

错误对象包含 `error.code`、可展示的 `error.message` 和表示能否重试的 `error.retryable`。先按 HTTP 状态判断处理方式。

`X-Forge-Error-Scope` 标明需要失效的浏览器快照范围。`instance` 表示实例登记失效，`task` 表示任务及其子资源失效，`session` 表示同一会话的所有转录查询失效，`resource` 表示文件树或文件预览的当前请求被拒。转录分页的 400 响应保留底层的任务或会话失效范围。该响应头不改变状态码、错误对象或重试约定。

| 状态 | 处理 |
|---|---|
| 400 | 修正参数或全文语法，处理失效的转录游标，或修复、改选格式受支持的文件。 |
| 403 | 检查本机来源、端口与安全文件范围。 |
| 404 | 重新读取登记、任务或文件树，确认目标仍存在。 |
| 405 | 改用 GET，服务不接受写请求。 |
| 413 | 图片超过预览上限，缩小原文件后重试或改选文件。 |
| 503 | 根据错误检查登记、根、库版本及可读性。库忙可稍后重试，缺库或不兼容须由操作者在工作台处理。 |

## 页面与工作区

根路径 `/` 保持全局矩阵，工作台为 `/w/:instanceId`，任务工作流为 `/w/:instanceId/tasks/:taskId`。实例成本仍为 `/w/:instanceId/cost`。每个路径段分别编码。任务的 `?tab=` 深链可打开证据工作区，未指定、空值、unknown 及 overview 显示五节点工作流。

| 当前页面或动作 | 查询范围 |
|---|---|
| 全局首页 | /api/home 与全局 /api/events。 |
| 工作台首屏 | /workspace 与全局事件；展开配置或归档才读取 /blueprint、/archived。 |
| 任务默认页 / overview | /workflow 与全局事件。 |
| sessions | 会话树，选中后读取对应转录，按需建立任务会话订阅。 |
| changes | 变更目录，选中文件后读取对应补丁。 |
| artifacts | 规格与运行文件，或原始事件。只读取所选子面板；媒体和验链按需读取。 |
| cost | 单任务成本或实例成本。 |

实时事件只刷新当前可见路径。在任务工作流主动展开「完整任务证据」或打开需要旧任务详情的证据模块时，按需取得旧任务详情。切换工作区保留绑定，变更目录和补丁可显示待刷新提示，通过手动刷新或调整仓、范围、提交、文件读取 Git 结果。

## 前端模块接入

在 `ui/src/modules/` 实现 React 组件，在 `ui/src/registry/index.ts` 导入组件并把声明加入 `entries`，然后运行 `bun run build`。壳层通过 `modulesFor(slot, artifactView?)` 读取编译期声明。每个模块有独立的渲染错误边界和重试按钮。

| 插槽 | 展示位置和刷新范围 |
|---|---|
| `cockpit` | L1 工作台内置内容之后。接收该实例内匹配主题的变化。 |
| `overview` | L2 五节点工作流之后。接收匹配当前任务及整个实例的主题变化。 |
| `sessions`、`changes`、`artifacts`、`cost` | 对应当前激活的 L3 证据工作区。接收匹配当前任务及整个实例的主题变化。 |
| `global` | L1 工作台和 L2 五节点工作流，接在各自页面专属模块之后。刷新范围同 `cockpit`。 |

- `id` 是全局唯一的稳定标识，`slot` 选定工作区，`title` 用于折叠入口和错误提示。壳层在当前插槽内按 `order` 从小到大排列。文件与事件下另用 `artifactView: "files" | "events"` 指定子面板。
- `defaultOpen: true` 让已激活工作区的模块直接显示。设为 `false` 时显示折叠按钮。`lazy: true` 在关闭时跳过组件挂载，非懒的折叠模块可在 `open: false` 时继续挂载。工作区及子面板切换时离开的模块卸载。
- `topics` 选择 `ledger.milestone`、`approval.changed`、`session.activity`、`instance.health` 中与数据有关的主题。匹配的通知与快照校对会推进 `revision`。`registry.updated` 由壳层处理。`connectionRevision` 标记连接断续和恢复。模块共享客户端和 EventSource 订阅。
- `component` 接收 `ModuleProps`。用 `instanceId` 和可选 `taskId` 构造读取路径。按工作区的资源约束，用 `open` 判断是否启用请求，将 `revision` 传给需要实时校对的 `useResource`。`workspace` 和 `workflow` 分别提供当前工作台和任务的共享权威投影。L1、L2 插槽使用这些已加载的上下文并遵守各自首屏查询范围。旧的 `overview`、`task` 为可选上下文，首屏可能为空。自定义 L3 模块默认兼容旧任务详情，打开对应证据工作区后壳层按需加载并提供 `task`，无需该详情时可声明 `needsTaskDetail: false`（内置 L3 模块均设置此项）。主题由壳层维护，组件使用 Tailwind CSS 4、本地样式变量及 `ui/src/components/ui/` 的本地组件。
- 任务页的 `openDig` 接受 `{ kind: "artifact", scope, path? }`、`{ kind: "event", seq? }`、`{ kind: "session", sessionId }` 和 `{ kind: "diff", repo, path, mode, commit? }`。壳层切换到对应工作区和子面板，组件经可选的 `target` 获取定位。规格范围无路径时，优先打开顶层 `ssot.md`，其次 `scope.md`，否则停留在规格目录。传入精确目标时，缺失会提示用户。直接打开网址或前进、后退仅恢复该网址的一级工作区。

### 从原有插槽迁移

把 `task-summary` 或 `task-dig` 声明改为模块需要的任务工作区插槽。内置待办、活动和归档任务由 L1 工作台呈现，内置门禁诊断由 L2 五节点工作流呈现。主动展开「完整任务证据」可查看旧任务详情的补充诊断和里程碑。自定义 `cockpit`、`overview`、`global` 模块继续注册在各自插槽。会话树与转录合入 `sessions`。目录与补丁合入 `changes`，通知与连接变化只更新待刷新提示，目录和补丁通过选择与手动刷新读取。`SpecRunViewer` 和 `LedgerEventsDrawer` 分别位于 `artifacts` 的 `files` 和 `events`。`CostDrawer` 是 `cost` 的内联单任务模块。迁移自定义模块时，选定对应资源的工作区并保留 `openDig` 定位调用。

### 注册示例

例如，把下面的组件保存到 `ui/src/modules/artifact-summary.tsx`，按需读取任务文件树并显示规格与运行目录的顶层条目数。

```tsx
import { taskApi, useResource } from "../client";
import { ResourceView } from "../components";
import type { ArtifactTree } from "../contracts";
import type { ModuleProps } from "../registry/types";

export function ArtifactSummary({ instanceId, taskId, open, revision }: ModuleProps) {
  const path = open && taskId ? `${taskApi(instanceId, taskId)}/artifacts` : null;
  const { resource, retry } = useResource<ArtifactTree>(path, revision);
  if (!path) return null;
  return (
    <ResourceView resource={resource} retry={retry}>
      {({ spec, run }) => (
        <p>
          规格条目 {spec.length} · 运行条目 {run.length}
        </p>
      )}
    </ResourceView>
  );
}
```

在 `ui/src/registry/index.ts` 添加导入 `import { ArtifactSummary } from "../modules/artifact-summary";`，再向 `entries` 添加以下声明。

```ts
  {
    id: "artifact-summary",
    slot: "artifacts",
    artifactView: "files",
    title: "任务文件概览",
    order: 60,
    defaultOpen: false,
    lazy: true,
    topics: ["ledger.milestone", "instance.health"],
    component: ArtifactSummary,
  },
```
