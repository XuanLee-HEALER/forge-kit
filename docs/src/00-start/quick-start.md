# 三分钟上手

开始正式开发前，先[安装 ForgeKit](installation.md)并为 Git 项目建立工作台。初始化会写入 Codex 规则与配置，建议用独立示例仓体验。随后可打开本机只读观测台确认项目登记。

## 初始化并登记项目

1. 将目录替换为 Git 主检出根。如果首次初始化因未受管的 `AGENTS.md` 或 Codex 配置报冲突，先核对并备份。

   ```sh
   workspace=/path/to/workspace
   forge init "$workspace"
   forge add-repo "$workspace" --workbench "$workspace"
   ```

2. `init` 返回安装结果和 `hooks_trust` 诊断，`add-repo` 返回仓名、仓库卡路径和是否新增登记。根仓登记示例：

   ```json
   {
     "repoName": ".",
     "cardPath": "/path/to/workspace/.workbench/root-repo.md",
     "registered": true
   }
   ```

3. 从工作台根查看当前配置和健康状态。

   ```sh
   cd "$workspace"
   export PATH="$PWD/.workbench/bin:$PATH"
   forge --help
   forge instance list --json
   forge doctor --json
   ```

多仓项目在共同父目录初始化，分别登记直属子仓的主检出（`.git` 为目录）。链接工作树在任务过程中另行关联。

```sh
workspace=/path/to/projects
forge init "$workspace"
forge add-repo "$workspace/repo-a" --workbench "$workspace"
forge add-repo "$workspace/repo-b" --workbench "$workspace"
```

## 启动本机 Observatory

1. 在刚才的终端运行前台服务。

   ```sh
   forge ui serve --cwd "$workspace"
   ```

2. 浏览器打开 [http://127.0.0.1:4318/](http://127.0.0.1:4318/)，确认列表出现实例。点击实例查看配置健康、待办与任务树（新实例可能为空），点击任务进入五节点工作流。

3. 点击顶栏「文档」或打开 [http://127.0.0.1:4318/docs/](http://127.0.0.1:4318/docs/)，确认离线书可读。服务仅绑定回环地址且无逐用户鉴权，请勿转发端口。按 Ctrl+C 停止服务。

初始化默认尝试登记工作台，省略 `--cwd` 可查看注册表中的多个实例。若未登记，执行 `forge ui register "$workspace"` 后启动服务。

## 确认 Codex 可执行工作流

正式开发前须核对项目约定、验证命令和 hooks。Hooks 是 Codex 在指定生命周期触发的本机程序，启用 Guard 操作判定及账本见证。

1. 在工作台运行 `forge apply --json`，按目录、清单、脚本和 CI 核对仓库卡。与 Codex 确定命令和目录，在 `.workbench/workbench.yaml` 配置验证阶段、评审角色、技术栈，在 `AGENTS.local.md` 完善私有规则。详见[工作台配置](../03-control-plane/workbench-and-config.md)。
2. 若在已有 Codex 会话初始化，退出后运行 `codex resume -C <dir> <session_id>` 恢复会话，或在工作台目录打开新会话。通过 `/hooks` 或 Codex Desktop Settings → Hooks 审查各 handler 并信任适用 hooks。
3. 重跑 `forge doctor --json`，处理问题并独立核对 `hooks_trust`。信任不足示例：

   ```json
   {
     "checked": true,
     "trustedCount": 1,
     "totalCount": 2,
     "hooksPath": "/path/to/workspace/.codex/hooks.json"
   }
   ```

   `checked: false` 表示信任状态未知（例如配置缺失、不可读或解析失败），两个计数均为零。`checked: true` 时前者是信任记录数，后者是待查 handler 数；记录数少于 handler 数时须核实未信任项，均为零表示没有待查 handler。计数相等仍须逐项检查；诊断独立于 `ok` 和退出状态。

选装全局 skill后，新会话可用 `$forge-kit` 获取初始化或交接帮助。可选安装 Rex（`forge rex install`），详见[Rex 原生终端协作](../03-control-plane/rex.md)。

## 开始第一项正式任务

1. 在工作台执行 `forge ledger status` 查已有任务，避免重复登记。以订单查询增加状态筛选为例，用 `$grill` 与 Codex 明确默认显示全部可见订单、选中待发货只显示可见的待发货订单、清空筛选恢复全部可见订单这些承诺，再由 `$feature` 登记并编排工作。
2. 完整模式下，记录统一需求承诺的文件 SSOT 完成后需操作者在主会话单独发送 `确认规格 <task-id>`，核对 `SPEC_CONFIRMED` 已入账，再独立派生技术与测试规格。独立评审通过并符合承诺和风险边界后冻结。
3. 实现及契约用例各自完成后，按适用角色审查固定候选，运行任务级 `forge verify --task <task-id> --mode all`，以 `forge ledger readiness <task-id> --json` 检查缺口。满足批准的终点后，在任务 checkout 执行 `forge ledger close <task-id>`，再核对并按需清理任务工作树和运行目录。

源码维护者完成构建后，可先在 ForgeKit 源码根运行下列命令，指定目标工作台。进入目标工作台后，按上文步骤使用其受管入口 `.workbench/bin/forge`。

```sh
workspace=/path/to/workspace
bun run forge init "$workspace"
bun run forge add-repo "$workspace" --workbench "$workspace"
bun run forge ui serve --cwd "$workspace"
```

在 ForgeKit 源码根还可用 `just docs-serve` 预览本地书，或用 `just docs-build` 生成 `docs/book/`。正式任务的各环节详见[完整开发流程](../02-workflow/ledger-and-evidence.md)。

源码路标：`src/cli/cli-workbench.ts`、`src/workbench-ops/install.ts`、`src/workbench-ops/repos.ts`、`src/workbench/doctor-hooks-trust.ts`、`src/ui/cli.ts`、`src/ui/http/server.ts`。
