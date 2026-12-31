# 安装、升级与卸载

forge-kit 仅支持 macOS（Darwin），专为 Codex 工作流编排设计。便携发行包包含 CLI、Observatory、离线 Book 及工作台受管资产。准备 Git、Bun 1.4.4 或更高版本，以及可用的 Codex 环境。

## 便携安装

默认安装 GitHub 上最新的已发布版本。从套件公开发行仓的首页或 Releases 页面确认完整 `owner/repo` 标识，再替换下例 `release_repo` 中的 `OWNER`。

```sh
release_repo="OWNER/forge-kit"
curl -fsSL "https://github.com/${release_repo}/releases/latest/download/install.sh" | bash
export PATH="$HOME/.local/bin:$PATH"
forge --version
```

如尚未安装 Git，可运行 `xcode-select --install`。Bun 的安装指南见 [bun.sh](https://bun.sh/)。

本书对应 v0.13.33 源码基线。下面以已发布的 v0.13.28 归档演示固定版本安装；待新版本正式发布后，再使用对应发行标签和归档。安装特定版本、指定目录，或查看完整参数时，可以先保存脚本到本地。

```sh
curl -fsSLO "https://github.com/${release_repo}/releases/latest/download/install.sh"
bash install.sh --help
bash install.sh --version v0.13.28 --prefix "$HOME/.local/share/forge-kit" --bin-dir "$HOME/.local/bin"
```

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--version` | `FORGE_VERSION` | 最新发布版 |
| `--prefix` | `FORGE_HOME` | `~/.local/share/forge-kit` |
| `--bin-dir` | `FORGE_BIN_DIR` | `~/.local/bin` |

显式参数优先于环境变量。

### 可选的 Codex 全局技能

便携安装完成后，安装器会在可交互的终端询问是否安装全局冷启动技能。
回答 `y` 或 `yes` 即安装，其他回答或直接回车则跳过。CI 或无可用终端时默认跳过。
也可用以下参数显式选择，无需询问，两参数不可同时使用。

```sh
bash install.sh --install-codex-skill
bash install.sh --skip-codex-skill
curl -fsSL "https://github.com/${release_repo}/releases/latest/download/install.sh" | bash -s -- --install-codex-skill
```

选择安装时需要 PATH 上可正常运行的 `codex --version`。全局技能安装于
`${CODEX_HOME:-$HOME/.codex}/skills/forge-kit/SKILL.md`，可在新的 Codex 会话中调用 `$forge-kit`。
安装器会报告实际安装路径。跳过时不需要可用的 Codex，也会保留原有全局技能。

若可选步骤失败，安装器会报告便携 CLI 已安装完成及技能失败的具体原因，并非零退出。
解决原因后，可用原安装参数加 `--install-codex-skill` 重试。
同名用户文件、目录、符号链接或已被修改的受管技能不会被覆盖。完整的受管技能可重复安装或随版本更新。
Codex 也会发现 `~/.agents/skills/` 中已有的技能，若存在同名项，调用时请核对 Codex 实际发现和选择的技能。

从 v0.13.20 起，已构建的源码版和便携版均可独立查询及安装当前发行的全局技能，无需先初始化工作台：

```sh
forge skill status --json
forge skill install
forge skill install --force --json
```

独立命令要求 PATH 上可用的 Codex CLI，或显式设置非空 `CODEX_HOME`。
`status` 只读，返回 `missing`（未安装）、`current`（当前）、`update_available`（可更新）或 `conflict`（冲突），以及实际目标路径。
`install` 返回 `installed`（首次安装）、`unchanged`（内容未变）或 `updated`（已更新）。
`--force` 可重新写入安全的受管副本，路径冲突、本地修改或无有效归属记录时仍会拒绝安装。
可在两条命令后加 `--json` 获取机器可读结果，或加 `--help` 查看用法。

两条命令成功返回时，JSON 均包含以下字段：

| 字段 | 含义 |
| --- | --- |
| `status` | 上述查询分类或安装结果 |
| `path` | 实际目标 `SKILL.md` 的绝对路径 |
| `tag` | 当前 CLI 所在发行版的标签，例如 `v0.13.28` |
| `installedTag` | 仅在查询结果为 `current` 或 `update_available` 时出现，表示已有受管副本的发行标签 |
| `reason` | 仅在查询结果为 `conflict` 时出现，说明检测到的冲突 |

`status` 完成检查并返回 `conflict` 时退出码仍为 0。自动化必须读取 `status` 字段，
确认没有冲突才进入安装步骤。安装遇到冲突时会保留原内容，向 stderr 报错并非零退出，
即使指定 `--json` 或 `--force` 也是如此。无法定位环境、发行资产无效等查询失败也会非零退出。
安装会重新验证目标，查询结果不能保证后续安装成功。

例如，独立的 `CODEX_HOME` 中已有用户创建的同名技能时，查询可能返回（路径为示例）：

```sh
forge skill status --json
```

```json
{"status":"conflict","reason":"Unmanaged or modified Codex Skill: /path/to/codex/skills/forge-kit","path":"/path/to/codex/skills/forge-kit/SKILL.md","tag":"v0.13.28"}
```

先根据 `path`、`reason` 检查目标及其祖先目录。若与便携安装目录或其他技能发现根重叠，
或存在不安全的链接、非目录祖先，先更正 `CODEX_HOME` 或路径配置，勿移动发行目录或盲目跟随链接。
若冲突来自确认属于自己的独立同名技能或本地修改的副本，备份完整目录（含现有管理记录），
再将该冲突目录移到技能发现根之外的安全位置。不要删除不明文件、伪造归属记录或摘要。
处理后重新查询，确认分类为 `missing`、`current` 或 `update_available`，再重试：

```sh
forge skill status --json
forge skill install --json
```

首次安装成功的示例：

```json
{"status":"installed","path":"/path/to/codex/skills/forge-kit/SKILL.md","tag":"v0.13.28"}
```

旧版本如无全局技能资产，默认跳过全局步骤，显式要求安装则报告失败。便携版升级或回退仍可完成，
已安装的全局技能会保留，直至用户选择安装含有效资产的版本来更新它。

### 离线安装和校验

从上述公开发行仓的 GitHub Releases 页面获取安装脚本、归档与同名摘要文件。在可离线访问这些文件的目录内运行：

```sh
shasum -a 256 -c forge-kit-v0.13.28-darwin.tar.gz.sha256
bash install.sh --local forge-kit-v0.13.28-darwin.tar.gz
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

若环境变量 `FORGE_VERSION` 固定了旧版本，升级时应取消设置或显式指定目标版本。
进入已初始化的工作台后，其 `.workbench/bin` 可能在 PATH 最前面。此时裸命令 `forge sync`
会使用工作台自己的 CLI，并可能从 `.workbench/kit-lock.json` 定位旧发行包。

升级发行包后，在每个需要更新的工作台中使用新安装入口的绝对路径进行同步。
以下示例使用默认安装目录。若通过 `--bin-dir` 或 `FORGE_BIN_DIR` 指定了其他目录，
将 `installed_forge` 换成安装器报告的实际绝对入口路径。

```sh
workspace=/path/to/workspace
installed_forge="$HOME/.local/bin/forge"
env -u FORGE_KIT_ROOT "$installed_forge" --version
env -u FORGE_KIT_ROOT "$installed_forge" sync "$workspace"
"$workspace/.workbench/bin/forge" --version
```

有效的 `FORGE_KIT_ROOT` 环境覆写优先于发行包自身的位置，因此同步命令为本次调用取消该覆写。
确认两次版本输出均为目标版本，并在工作台 `.workbench/kit-lock.json` 中核对 `kit_version`
和 `kit_root` 分别指向目标版本号及 `<prefix>/releases/v<ver>/` 的实际目录。
自定义 `--prefix` 或 `FORGE_HOME` 的安装应同样核对相应目录。

卸载用保存的安装脚本及原安装参数（或环境变量）执行：

```sh
bash install.sh --uninstall
```

卸载只移除该安装所管理的内容和入口，保留无关文件。工作台可以仍引用已卸载的发行包，
如需继续使用 Observatory，应重新安装并同步工作台。
卸载同时检查当前有效 Codex 根，仅清除有完整管理记录且未经修改的全局技能。
如果无法确认归属，安装器会保留内容并提示。卸载不要求 Codex 可用，保留相邻用户技能和其他发现根。
如需卸载便携版并保留已安装的受管全局技能，执行 `bash install.sh --uninstall --skip-codex-skill`。

## 从源码安装

维护或体验尚未发布的版本时，可从 forge-kit 的源码根运行：

```sh
bun install --frozen-lockfile
bun run build
bun run forge --help
```

完整构建需 `mdbook`、`mdbook-mermaid`，构建脚本从 PATH、`$CARGO_HOME/bin` 和 `~/.cargo/bin` 查找两项工具。
日常开发环境及统一的 just 入口见[开发与测试](../04-operations/development-and-testing.md)。
