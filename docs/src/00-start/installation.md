# 安装、升级与卸载

forge-kit 仅支持 macOS（Darwin），专为 Codex 工作流编排设计。便携发行包包含 CLI、Observatory、离线 Book 及工作台受管资产。准备 Git、Bun 1.4.4 或更高版本，以及可用的 Codex 环境。

## 便携安装

默认安装 GitHub 上最新的已发布版本。

```sh
curl -fsSL https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
forge --version
```

如尚未安装 Git，可运行 `xcode-select --install`。Bun 的安装指南见 [bun.sh](https://bun.sh/)。

安装特定版本、指定目录，或查看完整参数时，可以先保存脚本到本地。

```sh
curl -fsSLO https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh
bash install.sh --help
bash install.sh --version v0.13.9 --prefix "$HOME/.local/share/forge-kit" --bin-dir "$HOME/.local/bin"
```

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--version` | `FORGE_VERSION` | 最新发布版 |
| `--prefix` | `FORGE_HOME` | `~/.local/share/forge-kit` |
| `--bin-dir` | `FORGE_BIN_DIR` | `~/.local/bin` |

显式参数优先于环境变量。

### 离线安装和校验

从相同的 [GitHub Release](https://github.com/XuanLee-HEALER/forge-kit/releases) 获取安装脚本、归档与同名摘要文件。在可离线访问这些文件的目录内运行：

```sh
shasum -a 256 -c forge-kit-v0.13.9-darwin.tar.gz.sha256
bash install.sh --local forge-kit-v0.13.9-darwin.tar.gz
```

若摘要文件存放于其他位置，可附加 `--sha256 /path/to/checksum`。离线安装不会访问远端。
在线和离线安装均在解压前通过 SHA-256 校验包，检查归档内容并核对版本。
从同一来源下载的摘要只能证明归档与所提供摘要一致，不能提供独立签名保证。

### 升级与卸载

重新运行安装命令可安装新版本。安装目录按版本保存在 `<prefix>/releases/v<ver>/` 下，
`<prefix>/current` 指向当前版本，`<bin-dir>/forge` 指向当前版本的入口。
版本目录保留供仍引用旧发行包的工作台使用；同包同版本重装可复用已有目录。

下载、摘要、归档检查或版本核验失败时，安装应非零退出并保留原可用安装。安装不会覆盖无关入口。
成功时会报告安装路径与 PATH 提示，并核对实际入口的版本。

升级发行包后，在每个需要更新的工作台执行 `forge sync /path/to/workspace`，同步其受管 CLI 和骨架。
卸载用保存的安装脚本及原安装参数（或环境变量）执行：

```sh
bash install.sh --uninstall
```

卸载只移除该安装所管理的内容和入口，保留无关文件。工作台可以仍引用已卸载的发行包，
如需继续使用 Observatory，应重新安装并同步工作台。

## 从源码安装

维护或体验尚未发布的版本时，可从 forge-kit 的源码根运行：

```sh
bun install --frozen-lockfile
bun run build
bun run forge --help
```

完整构建需 `mdbook`、`mdbook-mermaid`，构建脚本从 PATH、`$CARGO_HOME/bin` 和 `~/.cargo/bin` 查找两项工具。
日常开发环境及统一的 just 入口见[开发与测试](../04-operations/development-and-testing.md)。
