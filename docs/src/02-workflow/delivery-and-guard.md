# 11. 受控交付与物理护栏

订单筛选完成评审和验收后，需要把已验证版本交到约定的目标。目标可能是本地候选、主干分支或实际部署环境，操作所需权限和回执也随之变化。ForgeKit 用 `$ship` 组织交付，以账本和具体环境证明目标是否真正到达。

## 交付终点及回执

终点表达任务需要达到的实际环境。交付前逐仓核对候选、冻结、测试锁、评审、验证、适用的防护核对、未解决 blocker 与必需验收证据。

```sh
forge ledger readiness order-filter --json
```

| 终点 | 需要的证明 |
| --- | --- |
| local | 满足本地任务门槛，保留候选 |
| push | 已核验远端引用包含候选 |
| pr | PR 已合 main，平台与目标版本核验通过 |
| fat | 中间环境对应的实际验收及配置所需回执 |
| prod | 上线目标的实际状态和版本证明 |

实例决定支持的终点、阶段和配置要求，子任务仅允许 local、push 或 fat。手工终验据实记录 pass/fail；若需 FAT 验收，按已获准的中间环境动作取证。

如果本次订单筛选的终点是 PR，合并后用 `forge ledger pr-sync <task-id> --repo <repo> --branch <branch>` 查询平台、源分支及目标 HEAD，以本地图或平台接口证明候选在主干可达。配置允许推送时，`push-sync` 核对远端引用和候选，网络查询后复核挂载与版本。分支关系不符无法取得回执。

如果订单筛选仍需联调或验收，但希望切换主会话继续工作，可登记 `forge ledger relay order-filter --summary "服务端筛选已完成" --next "页面联调"`，任务保持 OPEN。在 Rex 中可加 `--spawn` 自动派生，也可对已登记的当前有效接力执行 `forge rex relay order-filter`。同一接力序号至多派生一次，失败保留账本见证，明确未创建时可重试或手工启动新会话执行 `$ready order-filter`；结果不确定时须先核对可能已创建的窗格。

若已完成验证并准备交接成果，多任务发布可先分别 `handoff`，任务成为 HANDED_OFF 并保留 PR、已验 HEAD、Ledger-Tip 等见证。Rex 中可选 `--notify-session <target>` 随登记投递，或在单独登记后用 `forge rex handoff order-filter --to <target>` 投递当前见证，目标须为同工作台内唯一、仍在运行的 Codex 会话。两种通知入口择一，重复通知可能再次投递。

接收者自行核验 task ID、逐仓分支、已验 HEAD、PR 和 Ledger-Tip，再按原权限建批或吸收子任务。投递仅交接事实，人工批准、撤销和豁免指令不会通过此入口转交。投递失败保留账本见证，若发送结果不确定先人工核对目标输入；其他恢复方法见 [Rex](../03-control-plane/rex.md#自动接力与定向移交)。

按实际移交成员建发布批次，验证见证后进入获准 Runbook。成员变化须停止并复核。

配置声明的部署阶段可用独立只读观察器核查动作 ID、终点、版本和完成状态。部署命令成功仍须核验实际目标，回执齐备才执行 `forge ledger close order-filter`。

## Runbook 与快轨

Runbook 是保存精确动作与人工批准的发版单，登记前确定 repo、资源、候选、内容摘要及有效期。用 `forge ledger runbook create --help` 查询参数。分波交付可重复 `--repo` 选择同一 OPEN 任务的多个仓，省略 repo 时共享操作检查全部挂载仓。

操作者在主会话单独发送 `批准 <rb-id>`，Hook 核对绑定与摘要后置单据为 APPROVED，并关联批准会话及时效（普通提示批准默认 30 分钟）。执行前复核登记的动作和版本，发现漂移即停。普通发版单完成适用动作后可 `forge ledger runbook complete <rb-id>`，各任务仍须补齐终点证明。

快轨是在实例启用时可随冻结预批准范围和终点的机制。它保存冻结轮、规格摘要、允许路径、基线、策略上限和时效，实际交付仍检查候选与精确动作。

```sh
forge ledger fast-track prepare order-filter --to pr --paths 'src/orders/**'
```

上例适用于另获 PR 终点、快轨授权且实例支持时。操作者独立单行发送 `快轨批准 <ft-id>`，获批主会话用 `forge ship evaluate --envelope <ft-id>` 看计划，`forge ship run --envelope <ft-id>` 执行获准动作。

执行器记录动作的 claimed 和 confirmed，重试前核对已有结果，候选或目标漂移即停并保留确认回执。部署观察 pending 时按授权查询状态，使用有结束条件的等待，如 `gh run watch --exit-status`、`kubectl rollout status --timeout=<时限>`，禁止高频 sleep 或 write_stdin 短轮询。

## Guard 与 Hooks

Guard 在受管工具调用前保护本地资源。Hooks 接入 Codex 生命周期，在执行前判定许可，事后采集可证实的证据，在用户提示时解析人工批准。

| Hook | 职责 |
| --- | --- |
| PreToolUse | Guard 校验命令及写入目标 |
| PostToolUse | 从工具结果提取并归属提交或 PR 证据 |
| SessionStart | 任务记忆与会话起始恢复 |
| PostCompact | 压缩后恢复规则及记忆 |
| UserPromptSubmit | 校验主会话整句人工批准 |

> Shell AST（抽象语法树）将命令按语法结构表示，保留管道、条件分支、引号、重定向和嵌套命令关系。Guard 据此识别实际操作目标，账本采证也使用同一解析器判断命令归属。解析不确定时，受保护操作仍须按适用规则拒绝。

例如 `cd service && git status` 右侧使用切换后的目录，Guard 依据结构检查管道两端及重定向。账本采证只接受可明确归属的命令结构，二元命令链只接纳 `&&`，遇到管道不产生证据。

Guard 检查受保护分支、子任务边界、账本写入、冻结文件和测试锁。生产库、Secret、Kubernetes 原始 API（`--raw`）和端口转发（`port-forward`）等受独立策略约束；默认 Kubernetes 规则仍允许普通状态读取及权限探测（如 `kubectl auth can-i get secret/app -n prod`）。

命令解析失败、写入目标不确定、检查异常或耗尽预算时，根据适用保护拒绝操作。PostToolUse 无法确定可信结果或任务归属时缺少对应回执，应从正式入口核对，异常诊断位于 `.workbench/ledger/hook-errors.log`。

Guard 限制在 `.workbench/runs/` 内创建完整 Git clone 或 worktree，允许日志与报告。重型构建产物放 /tmp 或隔离检出，清理须复查路径身份、跨任务引用和活动租约。实例用 `extensions.runs_cleanup.protect_globs` 配置保留项。

## 应急授权与全局锁

破窗（Break-Glass）是单轨应急处置机制。常规研发时仍遵守 Guard；遇到获准的紧急运维事件，先准备独立单号，限定实际理由和时效。

```sh
forge guard break-glass prepare --reason "核对服务状态"
forge guard break-glass status
```

主会话操作者用整行 `进入应急模式 <bg-id>` 激活，TTL 默认 15 分钟，可设 1 到 60 分钟；待激活单可人工撤销。ACTIVE 时全局暂停常规研发写入、验证和委派，账本始终受保护，绑定的主会话在有效期内按实际授权处置，脱敏命令轨迹独立留存。

到期后豁免失效，全局锁仍持续至结账。确认结果后用 `forge guard break-glass exit <bg-id> --summary <结果>` 结账；应急授权及批准必须来自规定的人工主会话。

### 应急 JSON 输出

`forge guard break-glass status --json` 无当前单时返回 `{"current":null}`，存在待激活或活动单时返回包括状态及 TTL 的 current 对象。以下为 PREPARED 示例。

```json
{
  "current": {
    "break_glass_id": "bg-example",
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

`forge guard break-glass list --json` 返回 `{"records":[]}` 或按开单从新到旧的记录，每条含 commands 数组。状态包括 PREPARED、ACTIVE、CLOSED、REVOKED；仅 ACTIVE 单达到 expires_at 时 expired 为 true，激活后记录会话及激活、到期时间，结账后填写退出时间和摘要。

commands 按提交顺序保存脱敏 command、cwd 及轨迹时间，未登记工具结果时 returned_at 为 null，exit_code 为 null 表示未知。报错已有未结单时，按 status 判断待激活单的撤销或 ACTIVE 单的结账，核实当前单号和实际状态。

实现入口见 `src/ship/ship-preflight.ts`、`ship-execute.ts`、`src/ledger/delivery/runbook.ts`、`fast-track.ts`、`src/guard/evaluate.ts`、`break-glass-cli.ts` 和 `src/command-analysis/shell-ast.ts`。
