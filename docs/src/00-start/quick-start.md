# 三分钟上手

先[安装 forge-kit](installation.md)。如果已选择安装全局 Codex 技能，可在普通仓或未初始化的工作台
打开新 Codex 会话并调用 `$forge-kit`，让 Codex 根据真实检出、项目配置和你的确认辅助初始化与交接。

下例使用已安装的便携 CLI，将 `/path/to/workspace` 换成已有 Git 主检出根目录。
初始化会安装 Codex 配置和工作约定，建议先用独立示例仓体验。

```sh
workspace=/path/to/workspace
forge init "$workspace"
forge add-repo "$workspace" --workbench "$workspace"
forge ui serve --cwd "$workspace"
```

从源码根体验时，在已完成构建后可用原来的源码入口：

```sh
workspace=/path/to/workspace
bun run forge init "$workspace"
bun run forge add-repo "$workspace" --workbench "$workspace"
bun run forge ui serve --cwd "$workspace"
```

打开 [本机 Observatory](http://127.0.0.1:4318/)。根路径展示所有登记工作台及活动任务；点击实例进入工作台健康、待办与任务树，点击任务进入五节点工作流。新实例可以没有任务。归档、配置详情和具体证据在展开时读取。顶栏可切换亮暗主题，使用 Cmd+K 快速跳转。
完整发行包在 `dist/docs/` 提供设计与架构档案，启动服务后点击顶栏「文档」或打开
[本机文档](http://127.0.0.1:4318/docs/)，即可离线浏览。运行时只需发行包中的编译产物。
服务在前台运行，按 Ctrl+C 停止。服务只绑定 loopback，接口没有逐用户鉴权，请勿转发端口。

在另一个终端进入工作台，查看已安装的命令与实例配置。

```sh
cd /path/to/workspace
export PATH="$PWD/.workbench/bin:$PATH"
forge --help
forge instance list --json
```

多仓项目可以在共同父目录初始化，并分别登记直属子仓。

```sh
workspace=/path/to/projects
forge init "$workspace"
forge add-repo "$workspace/repo-a" --workbench "$workspace"
forge add-repo "$workspace/repo-b" --workbench "$workspace"
```

`init` 默认尝试登记工作台。省略 `ui serve` 的 `--cwd` 可查看注册表中的多个实例。
开始正式验证前，在 `.workbench/workbench.yaml` 中声明共享或仓级验证阶段。
在工作台运行 `forge apply --json`，根据实际目录、项目清单、脚本、CI 和仓库约定校对命令与工作目录。
和 Codex 一起核对根仓或子仓卡、`.workbench/workbench.yaml` 的准备与验证阶段、`review`、`tech_stack`
及最小 `AGENTS.local.md`。用 `forge doctor --json` 检查结果。`forge init <dir>` 成功后的 JSON 与 `forge doctor --json` 均通过 `hooks_trust` 独立提供 Codex hooks 信任诊断。

例如，以下为诊断中的 `hooks_trust` 片段：

```json
{
  "checked": true,
  "trustedCount": 1,
  "totalCount": 2,
  "hooksPath": "/path/to/workspace/.codex/hooks.json",
  "hint": "If you just initialized this workbench in an existing Codex session, that session cannot discover the new .codex/hooks.json. Exit and run codex resume -C <dir> <session_id>, or open a new Codex session in the workbench directory. Then review and trust the hooks via /hooks (or Codex Desktop Settings → Hooks) to activate guard & ledger hooks."
}
```

- `checked: false` 表示信任状态未知（如配置缺失、不可读或解析失败），两个计数均为 `0`。
- `checked: true` 时，`trustedCount` 与 `totalCount` 分别为信任记录数与待检查的 handler 总数。
  前者小于后者表示仍有未信任的 handler，可选字段 `hint` 提供处理指引。两项均为 `0` 表示没有待检查的 handler。
  计数未逐项核对当前 handler 或其内容，即使相等也不能据此确认每个 handler 的有效信任。
- `hooksPath` 是本次检查的 hooks 配置路径。信任诊断独立于 `ok` 和进程退出状态，两者成功时仍可能存在未知或未信任的 hooks。

如果刚在已有 Codex 会话中初始化工作台，当前会话无法发现新建的 `.codex/hooks.json`。
先退出，执行 `codex resume -C <dir> <session_id>` 恢复会话，或在实际工作台目录新开 Codex 会话，再审查和信任 hooks。
交接前始终进入本工作台的 Codex 会话，通过 `/hooks` 或 Codex Desktop Settings → Hooks 实际核实当前 hooks 的信任状态，并审批合适的未信任 hooks，
重新运行 `forge doctor --json` 检查信任状态并解决其他问题，确认后再交接。可选运行 `forge rex install` 和 `forge ui start`，然后进入实例目录重启或新开 Codex 会话，
即可加载该实例受管的 `AGENTS.md` 与完整工作流技能。

## 开始第一项正式任务

在工作台内通过 `forge ledger status` 查已有任务，避免同一变更重复登记。首次任务由 `$grill` 对齐可观察承诺、验收与授权终点，再由 `$feature` 在账本登记并组织实施。完整模式先写 SSOT，待操作者在主会话单独发送 `确认规格 <task-id>`，核对 `SPEC_CONFIRMED` 入账后，才独立派生技术与测试规格。两份派生规格独立评审通过且符合承诺、风险边界后自动冻结。

实现与契约测试分别派发；提交并锁定用例后，依据适用评审角色与实际验证证据补齐缺口。最终执行任务级 `forge verify --task <task-id> --mode all`，检查 `forge ledger readiness <task-id> --json`，按获准终点完成交付，再在任务 checkout 执行 `forge ledger close <task-id>`。成功后预览任务工作树与运行目录清理，核实删除范围再应用。详见[规格冻结](../02-engine/spec-and-freeze.md)、[验证与夹具](../02-engine/verify-and-fixtures.md)及[交付](../02-engine/delivery-and-ship.md)。

更多配置见[实例配置与扩展契约](../03-workbench/instance-configuration.md)，升级见[实例与同步](../03-workbench/instance-and-sync.md)，更多 CLI 命令与排障入口见
[CLI 命令树](../04-operations/cli-and-troubleshooting.md)。

在线版本可从公开发行仓的 GitHub Pages 入口阅读。
维护者也可以从源码运行 `just docs-serve`（底层 `bun run docs:serve`）预览，
或运行 `just docs-build`（底层 `bun run docs:build`）生成 `docs/book/`。
Mermaid 脚本随书提供，离线浏览无需外部脚本。
