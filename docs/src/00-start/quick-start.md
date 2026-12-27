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

打开 [本机 Observatory](http://127.0.0.1:4318/)。新实例可以没有任务。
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
及最小 `AGENTS.local.md`。用 `forge doctor --json` 检查结果，其中 `hooks_trust` 独立提供 Codex hooks 信任诊断。
进入本工作台的 Codex 会话，通过 `/hooks` 或 Codex Desktop Settings → Hooks 核实未知信任状态或审批合适的未信任 hooks，
重新检查并解决问题。可选运行 `forge rex install` 和 `forge ui start`，然后进入实例目录重启或新开 Codex 会话，
即可加载该实例受管的 `AGENTS.md` 与完整工作流技能。

更多配置见[实例与同步](../03-workbench/instance-and-sync.md)，更多 CLI 命令与排障入口见
[CLI 命令树](../04-operations/cli-and-troubleshooting.md)。

在线版本可从 [GitHub Pages](https://xuanlee-healer.github.io/forge-kit/) 阅读。
维护者也可以从源码运行 `just docs-serve`（底层 `bun run docs:serve`）预览，
或运行 `just docs-build`（底层 `bun run docs:build`）生成 `docs/book/`。
Mermaid 脚本随书提供，离线浏览无需外部脚本。
