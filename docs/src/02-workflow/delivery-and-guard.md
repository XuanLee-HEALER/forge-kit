# 9. 受控交付与物理护栏

Observatory 读模型案例的实现与回归测试合入 `98fdd424`，这证明对应提交已进入主干。交付的其他事实，例如中间部署、批准会话或验证通过，仍需要各自的账本回执。使用 `$ship` 依据目标终点和实际授权办理交付。

## 交付终点及回执

终点表达任务需要达到的实际环境。交付前逐仓核对候选、冻结、测试锁、评审、验证、适用的防护核对、未解决 blocker 与必需验收证据。

```sh
forge ledger readiness read-model --json
```

| 终点 | 需要的证明 |
| --- | --- |
| local | 满足本地任务门槛，保留候选 |
| push | 已核验远端引用包含候选 |
| pr | PR 已合 main，平台与目标版本核验通过 |
| fat | 中间环境对应的实际验收及配置所需回执 |
| prod | 上线目标的实际状态和版本证明 |

实例决定支持的终点、阶段和配置要求，子任务仅允许 local、push 或 fat。手工终验按实际 pass/fail 记录，若需要 FAT 环境验收，先按已获准的中间环境动作采集真实结果。

PR 合并后用 `forge ledger pr-sync <task-id> --repo <repo> --branch <branch>` 查询平台、源分支及目标 HEAD，从本地图或平台接口证明候选在主干可达。配置允许已执行的推送时，`push-sync` 核对远端引用和候选，网络查询后还要复核挂载及版本；分支关系不满足就无法取得相应回执。

多任务发布可以先分别 `handoff`，移交使任务成为 HANDED_OFF，保留 PR、已验 HEAD 及 Ledger-Tip 等见证。发布批次根据实际移交成员建立，验证同一份见证，再进入获准 Runbook；成员发生变化应停止并复核。

配置声明的部署阶段可使用独立只读观察器核查动作 ID、终点、版本及完成状态。仅部署命令退出成功不足以证明上线，实际目标回执齐备后才可执行 `forge ledger close read-model`。

## Runbook 与快轨

Runbook 是保存精确动作与人工批准的发版单，登记动作前先确定 repo、资源、候选、内容摘要及有效期。用 `forge ledger runbook create --help` 查询动作参数；分波交付可重复指定 `--repo`，选取同一 OPEN 任务的多个仓，省略 repo 时共享操作检查全部挂载仓。

操作者在主会话单独发送 `批准 <rb-id>`，Hook 核对绑定和摘要后，将单据置为 APPROVED 并关联批准会话和时效（普通提示批准默认 30 分钟）。动作执行前重新核验数据，出现漂移则停止；普通发版单完成适用动作后可 `forge ledger runbook complete <rb-id>`，各任务仍需补齐终点证明。

快轨是在实例启用时可随冻结预批准范围和终点的机制。它保存冻结轮、规格摘要、允许路径、基线、策略上限和时效，实际交付仍检查候选与精确动作。

```sh
forge ledger fast-track prepare read-model --to pr --paths 'src/ui/**'
```

以上为另获 PR 终点及相应快轨授权时的准备形式，需实例配置支持。操作者独立单行发送 `快轨批准 <ft-id>` 后，获批主会话使用 `forge ship evaluate --envelope <ft-id>` 查看计划，`forge ship run --envelope <ft-id>` 执行符合授权的动作。

执行器记录各动作的 claimed 和 confirmed，重试前优先核对已有结果，候选或目标漂移则停止并保留已确认回执。部署观察仍 pending 时，在授权范围内查询状态；使用有结束条件的等待，例如 `gh run watch --exit-status` 或 `kubectl rollout status --timeout=<时限>`，禁止高频 sleep 或 write_stdin 短轮询。

## Guard 与 Hooks

Guard 是受管工具调用执行前的本地保护组件。Hooks 是 Codex 生命周期事件接线，事前判断动作是否许可，事后在可证实的情况下采集证据，并在用户提示时解析有效人工批准。

| Hook | 职责 |
| --- | --- |
| PreToolUse | Guard 校验命令及写入目标 |
| PostToolUse | 从工具结果提取并归属提交或 PR 证据 |
| SessionStart | 任务记忆与会话起始恢复 |
| PostCompact | 压缩后恢复规则及记忆 |
| UserPromptSubmit | 校验主会话整句人工批准 |

Shell AST（抽象语法树）保留管道、条件分支、引号、重定向和嵌套命令的语法关系。Guard 与账本采证共同使用 Shell 解析支撑各自的职责；例如 `cd service && git status` 右侧使用切换完成后的目录，管道及重定向也按结构逐项处理。

Guard 检查受保护分支、子任务边界、账本写入、冻结文件和测试锁。生产库、Secret、 Kubernetes 原始 API（`--raw`）和端口转发（`port-forward`）等受独立策略约束；默认 Kubernetes 规则仍允许普通状态读取及权限探测（如 `kubectl auth can-i get secret/app -n prod`）。

命令解析失败、写入目标不确定、检查异常或耗尽预算时，根据适用保护拒绝操作。PostToolUse 无法确定可信结果或任务归属时缺少对应回执，应从正式入口核对，异常诊断位于 `.workbench/ledger/hook-errors.log`。

Guard 还限制在 `.workbench/runs/` 内创建完整 Git clone 或 worktree，日志与报告可正常留存。重型构建产物使用 /tmp 或隔离验证，清理须复查路径身份、跨任务引用和活动租约；实例可通过 `extensions.runs_cleanup.protect_globs` 配置保留项。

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
