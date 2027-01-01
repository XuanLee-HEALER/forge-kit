# 2. 两大物理基座：Git 与 Codex

ForgeKit 强依赖 Git 和 Codex。Git 提供可复核的版本及范围，Codex 组织模型会话并在工具调用时执行工作台规则。

## 用 Git 定位证据

分支是可移动的提交引用，工作树是正在编辑的文件目录。多个工作树共享对象库，各自拥有检出分支和未提交文件，可并行开发。提交 SHA 标识 Git 提交，内容或父提交变化都会改变其身份。

例如评审时分支指向 H1，修复后指向 H2。旧评审范围和验证回执仍可追溯 H1，是否覆盖 H2 须按差异、提交历史及验证输入重新判定。

账本将任务挂载到一个或多个仓库分支，按完整 SHA 和范围判定证据适用性。验证可独立检出目标提交，以隔离未提交文件的影响。

## Codex 会话与工作约定

Codex 会话容量有限，长任务可能经历压缩或接力。工作台保存规格、账本及记录，用任务记忆恢复事实；恢复后仍须实读分支和 HEAD。

继承父会话历史容易带入未确认假设和旧判断。独立 Agent 按任务书取得已确认输入、权限、文件归属和完成条件，各自承担下列职责。

| 角色 | 职责 |
| --- | --- |
| `scanner` | 只读检索、定位代码和日志。 |
| `analyst` | 只读分析因果与方案取舍。 |
| `implementer` | 在指定范围内实现及自测。 |
| `executor` | 执行确定性的多步操作与完整验证，返回回执。 |
| `reviewer` | 独立核对规格与用例。 |
| `review-controller` | 分片组织评审并综合结果。 |
| `reviewer-*` | 按业务、质量等专项职责进行评审。 |

Codex 的 `spawn_agent` 创建独立会话，`fork_turns="none"` 阻止新 Agent 继承父会话历史。Agent 仍共享文件系统，文件访问与修改范围由任务书及实际权限约束。提交评审按 `forge ledger review-plan` 派发专项评审角色或 `review-controller`，详见[固定版本评审](../02-workflow/review-and-security.md)。

首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

## 生命周期钩子

Hooks 是 Codex 在指定生命周期调用的本机程序。初始化写入 `.codex/hooks.json` 接入工作台 CLI，操作者须在实际会话审查并信任 hooks。

| 节点 | 工作台用途 |
| --- | --- |
| `PreToolUse` | 调用 `forge guard`，按配置和当前上下文判定工具操作。 |
| `PostToolUse` | 调用 `forge ledger-hook`，处理已经发生的工具操作。 |
| `UserPromptSubmit` | 采集操作者输入，识别适用的人工确认或审批。 |
| `SessionStart` | 建立会话上下文。 |
| `PostCompact` | 在上下文压缩后恢复适用的任务工作信息。 |

受管配置与钩子执行工作台规则，平台负责工具权限。旧会话安装 hooks 后，须恢复或重开会话并核对信任状态。

## 多仓关联

工作台可以是 Git 主检出或多个业务仓的父目录。登记根仓或直属子仓后，按仓库标识定位代码、实例策略及证据。

每仓登记主检出一次，任务挂载区分工作分支与工作树。跨仓任务可维护多个候选 SHA，各仓按有效策略评审、验证及交付。

源码路标：`src/git/commit-revision.ts`、`src/git/git-range.ts`、`src/git/worktrees.ts`、`src/workbench/locate-repo.ts`、`src/workbench-ops/repos.ts`、`core/.codex/hooks.json`、`src/hooks/ledger-hook.ts`。
