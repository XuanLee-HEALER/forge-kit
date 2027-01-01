# 2. 两大物理基座：Git 与 Codex

ForgeKit 依赖 Git 界定代码事实，依赖 Codex 组织模型会话和执行生命周期规则。两者提供不同的边界：前者让版本和范围可复核，后者让工作台规则随实际工具操作生效。

## 用 Git 定位证据

分支是可移动的提交引用，工作树则是用户或 Agent 正在编辑的文件目录。多个 Git 工作树可以共享对象库，却拥有各自检出的分支和未提交文件，适合并行开发。提交 SHA 是 Git 对象的内容身份，提交内容及父提交发生变化都会产生新的提交身份。

例如，评审通过时分支指向 H1，修复后指向 H2。此前的评审范围和验证回执仍可用于追溯 H1，但是否覆盖 H2 必须结合实际差异、提交历史与验证输入重新判定。

ForgeKit 在账本中将任务挂载到一个或多个仓库的分支，并用完整提交身份和范围确定证据适用性。验证可独立检出目标提交，减少当前编辑目录中未提交文件对结果的影响。

## Codex 会话与工作约定

一次 Codex 会话的上下文容量有限，长任务可能经历压缩或接力。ForgeKit 将规格、账本及可复查记录保留在工作台，通过任务记忆帮助新会话恢复事实；恢复后仍要实读当前分支和 HEAD。

操作者确认需求后，独立的 Agent 依据任务书执行不同职责。首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。

## 生命周期钩子

Hooks 是 Codex 在指定生命周期节点调用的本机程序。初始化工作台会安装 `.codex/hooks.json`，把这些节点接到工作台自己的 CLI；操作者须在实际工作台会话中审查并信任相应 hooks。

| 节点 | 工作台用途 |
| --- | --- |
| `PreToolUse` | 调用 `forge guard`，按配置和当前上下文判定工具操作。 |
| `PostToolUse` | 调用 `forge ledger-hook`，处理已经发生的工具操作。 |
| `UserPromptSubmit` | 采集操作者输入，识别适用的人工确认或审批。 |
| `SessionStart` | 建立会话上下文。 |
| `PostCompact` | 在上下文压缩后恢复适用的任务工作信息。 |

工作台规则由 Codex 的受管配置和钩子共同执行，平台自身仍负责工具权限。若在旧会话中新装了 hooks，需要恢复或重开会话并实际核对信任状态。

## 多仓关联

工作台可以本身就是 Git 主检出，也可以是多个业务仓的父目录。登记根目录或直属子仓后，ForgeKit 使用工作台中的仓库标识定位代码、实例策略和任务证据。

一个仓库登记一次主检出，具体工作分支和工作树通过任务挂载区分。这样一个跨仓任务可以同时维护多个候选 SHA，而每个仓库仍按其有效策略完成评审、验证及交付。

源码路标：`src/git/commit-revision.ts`、`src/git/git-range.ts`、`src/git/worktrees.ts`、`src/workbench/locate-repo.ts`、`src/workbench-ops/repos.ts`、`core/.codex/hooks.json`、`src/hooks/ledger-hook.ts`。
