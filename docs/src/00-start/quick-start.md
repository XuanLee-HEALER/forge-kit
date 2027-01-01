# 三分钟上手

目标是用一个已有 Git 主检出初始化工作台，打开本机只读观测台并确认登记成功。先[安装 ForgeKit](installation.md)；建议使用独立示例仓体验，因为初始化会在目录中写入 Codex 规则与配置。

## 初始化并登记项目

1. 将下例目录改为已有 Git 主检出根目录。首次初始化时，如果存在未受管的 `AGENTS.md` 或 Codex 配置，安装器会报冲突，应先核对并备份。

   ```sh
   workspace=/path/to/workspace
   forge init "$workspace"
   forge add-repo "$workspace" --workbench "$workspace"
   ```

2. 检查命令输出。`init` 成功后提供安装结果与 `hooks_trust` 诊断，`add-repo` 返回仓名、仓库卡路径及是否新增登记。根仓登记时，返回形状如下（路径为示例）。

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

多仓项目可以在共同父目录初始化后，分别登记直属子仓。登记应使用主检出目录（`.git` 为目录），已有的链接工作树在任务过程中另行关联。

```sh
workspace=/path/to/projects
forge init "$workspace"
forge add-repo "$workspace/repo-a" --workbench "$workspace"
forge add-repo "$workspace/repo-b" --workbench "$workspace"
```

## 启动本机 Observatory

1. 保持刚才终端中的 `workspace` 指向目标工作台，运行前台服务。

   ```sh
   forge ui serve --cwd "$workspace"
   ```

2. 浏览器打开 [http://127.0.0.1:4318/](http://127.0.0.1:4318/)，确认列表中出现实例。点击实例，可查看配置健康、待办与任务树；新实例可能尚无任务。点击任务可进入五节点工作流。

3. 点击顶栏「文档」或打开 [http://127.0.0.1:4318/docs/](http://127.0.0.1:4318/docs/)，确认离线书可读取。服务仅绑定回环地址且无逐用户鉴权，请勿转发端口。在前台终端按 Ctrl+C 即可停止。

初始化默认尝试登记工作台，省略 `--cwd` 可以查看注册表中的多个实例。若工作台未登记，可显式执行 `forge ui register "$workspace"`，再运行服务。

## 确认 Codex 可执行工作流

将工作台用于正式开发前，需要核对项目约定、验证命令和 hooks。Hooks 是 Codex 在指定生命周期触发的本机程序，用于启用 Guard 操作判定及账本见证。

1. 在工作台运行 `forge apply --json`，根据目录、项目清单、脚本和 CI 核对仓库卡。与 Codex 一起确定实际命令和工作目录，在 `.workbench/workbench.yaml` 中配置验证阶段、评审角色、技术栈，完善 `AGENTS.local.md` 的私有规则。详见[工作台配置](../03-control-plane/workbench-and-config.md)。
2. 如果初始化发生在已有 Codex 会话内，退出后运行 `codex resume -C <dir> <session_id>` 恢复会话，或在工作台目录打开新会话。通过 `/hooks` 或 Codex Desktop Settings → Hooks 实际检查各 handler 并审查、信任适用 hooks。
3. 重新运行 `forge doctor --json`，处理其报告的问题，并独立检查 `hooks_trust` 诊断。以下为信任不足时的字段示例。

   ```json
   {
     "checked": true,
     "trustedCount": 1,
     "totalCount": 2,
     "hooksPath": "/path/to/workspace/.codex/hooks.json"
   }
   ```

   `checked: false` 表示信任状态未知（例如配置缺失、不可读或解析失败），两个计数均为零。`checked: true` 时前者是信任记录数，后者是待查 handler 数；前者小于后者表示需要核实未信任项，两者均为零表示没有待检查 handler。计数相等也不能确认当前每个 handler 都有效受信，诊断独立于 `ok` 和退出状态。

如果选装了全局技能，也可以在新 Codex 会话中通过 `$forge-kit` 获得初始化或交接帮助。可选安装 Rex 协作入口（`forge rex install`），详见[Rex 原生终端协作](../03-control-plane/rex.md)。

## 开始第一项正式任务

1. 在工作台执行 `forge ledger status` 查已有任务，避免重复登记。用 `$grill` 与 Codex 澄清可观察承诺和验收边界，再由 `$feature` 登记并编排工作。
2. 完整模式下，SSOT 完成后需操作者在主会话单独发送 `确认规格 <task-id>`，核对 `SPEC_CONFIRMED` 已入账，再独立派生技术与测试规格。独立评审通过并符合承诺和风险边界后冻结。
3. 实现及契约用例各自完成后，按适用角色审查固定候选，运行任务级 `forge verify --task <task-id> --mode all`，以 `forge ledger readiness <task-id> --json` 检查缺口。满足批准的终点后，在任务 checkout 执行 `forge ledger close <task-id>`，再核对并按需清理任务工作树和运行目录。

从[完整开发流程](../02-workflow/ledger-and-evidence.md)开始，可以看到从确认到交付的各个环节。源码维护者可在完成构建后将命令中的 `forge` 换为 `bun run forge` 运行；本地书可用 `just docs-serve` 预览，或用 `just docs-build` 生成 `docs/book/`。

源码路标：`src/cli/cli-workbench.ts`、`src/workbench-ops/install.ts`、`src/workbench-ops/repos.ts`、`src/workbench/doctor-hooks-trust.ts`、`src/ui/cli.ts`、`src/ui/http/server.ts`。
