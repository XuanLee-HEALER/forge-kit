# 安装、升级与卸载

安装 ForgeKit 后，开发者可以在现有 Git 项目中直接建立工作台。便携包包含 CLI、Observatory 本地服务与界面、离线书和工作台受管资产。安装要求 macOS（Darwin）、可用的 Git 和符合发行包要求的 Bun（最低要求见源码根的 `package.json` 中的 `engines.bun`），工作流还要求 Codex。

## 便携安装

1. 如果 Git 尚未安装，运行 `xcode-select --install`。Bun 的安装方法见 [bun.sh](https://bun.sh/)。
2. 从发行仓首页或 Releases 确认完整 `owner/repo` 标识，将下例中的 `OWNER` 替换为发行仓所有者。

   ```sh
   release_repo="OWNER/forge-kit"
   curl -fsSL "https://github.com/${release_repo}/releases/latest/download/install.sh" | bash
   export PATH="$HOME/.local/bin:$PATH"
   forge --version
   ```

3. 确认入口、安装路径和版本输出。按[三分钟上手](quick-start.md)初始化工作台。

需要安装特定发行版本时，将下列 `<version>` 替换为实际已发布的版本标签（含 v 前缀）。当前源码尚未正式发布时，可按下文从源码构建本地归档。

```sh
curl -fsSLO "https://github.com/${release_repo}/releases/latest/download/install.sh"
bash install.sh --help
bash install.sh --version "<version>" --prefix "$HOME/.local/share/forge-kit" --bin-dir "$HOME/.local/bin"
```

显式参数优先于环境变量。默认安装路径与入口如下。

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--version` | `FORGE_VERSION` | 最新已发布版本 |
| `--prefix` | `FORGE_HOME` | `~/.local/share/forge-kit` |
| `--bin-dir` | `FORGE_BIN_DIR` | `~/.local/bin` |

## 可选的 Codex 全局 skill

便携安装后，安装器询问交互终端用户是否安装全局冷启动 skill（Codex 可调用的步骤与约定）。回答 `y` 或 `yes` 安装，其他回答或回车跳过；CI 或无可用终端时默认跳过。非交互安装可任选下列一个选项，两者互斥。

```sh
bash install.sh --install-codex-skill
bash install.sh --skip-codex-skill
```

安装 skill 要求 PATH 中的 `codex --version` 正常运行。目标为 `${CODEX_HOME:-$HOME/.codex}/skills/forge-kit/SKILL.md`，安装器报告实际路径。新会话中调用 `$forge-kit`。

skill 安装失败时，安装器报告 CLI 已装好及 skill 错误，并以非零状态退出。排除原因后，用原安装的版本、目录及归档参数，指定 `--install-codex-skill` 重试。

旧版本缺少 skill 资产时默认跳过，显式安装会报错。升级或回退时，已有 skill 保留到用户选择更新。

### 独立查询与安装 skill

已构建的源码版和便携版无需初始化即可管理 skill。要求 PATH 中有可用 Codex CLI，或设置非空 `CODEX_HOME`。

```sh
forge skill status --json
forge skill install
forge skill install --force --json
```

查询返回 `missing`（未安装）、`current`（当前）、`update_available`（可更新）或 `conflict`（冲突），安装返回 `installed`、`unchanged` 或 `updated`。`--force` 仍拒绝覆盖同名用户 skill、符号链接及修改过或归属不明的副本。

| JSON 字段 | 含义 |
| --- | --- |
| `status` | 查询分类或安装结果 |
| `path` | 实际目标 `SKILL.md` 路径 |
| `tag` | 当前 CLI 发行标签 |
| `installedTag` | 查询结果为 `current` 或 `update_available` 时已有副本的标签 |
| `reason` | 查询结果为 `conflict` 时的原因 |

查询返回 `conflict` 仍退出 0，自动化须判断 `status`。安装前重验目标身份，冲突时保留内容、向 stderr 报错并以非零状态退出。查询环境或资产无效也非零退出。

冲突时按 `reason` 和 `path` 检查目标及祖先目录，修正错误配置。若为自有 skill 或修改过的副本，备份完整目录后移出 skill 发现根。Codex 还可能发现 `~/.agents/skills/` 中的同名 skill，须核对实际选择。重新查询后再安装。

## 离线安装与完整性检查

发布后从 Releases 获取安装脚本、归档及同名摘要。发布前可从源码完成构建与打包（见[自举维护](../99-appendix/architecture-and-maintenance.md)），进入 `dist-release/` 或存放这三份文件的目录，将 `<version>` 替换为归档名中的实际标签后执行。

```sh
version="<version>"
shasum -a 256 -c "forge-kit-${version}-darwin.tar.gz.sha256"
bash install.sh --local "forge-kit-${version}-darwin.tar.gz"
```

摘要另存时，加 `--sha256 /path/to/checksum`；本地安装不访问远端。两种方式均在解压前校验 SHA-256 摘要、归档成员及版本，验证解压树和 CLI 输出后切换入口。同源摘要校验内容一致性，独立签名须另行建立信任。

## 升级发行包和工作台

版本位于 `<prefix>/releases/v<ver>/`，`<prefix>/current` 指向当前版本，入口为 `<bin-dir>/forge`。安装、卸载加目录锁，依据 `.forge-install.json` 归属及指纹拒绝覆盖不完整版本。保留旧版本供仍引用它的工作台使用。

1. 重新执行安装命令。如果环境变量 `FORGE_VERSION` 固定旧版本，取消设置或显式指定新版本。
2. 用新入口同步工作台。PATH 可能优先命中 `.workbench/bin/forge`，`FORGE_KIT_ROOT` 则会覆写套件位置。

   ```sh
   workspace=/path/to/workspace
   installed_forge="$HOME/.local/bin/forge"
   env -u FORGE_KIT_ROOT "$installed_forge" --version
   env -u FORGE_KIT_ROOT "$installed_forge" sync "$workspace"
   "$workspace/.workbench/bin/forge" --version
   ```

3. 确认新入口及工作台入口的版本输出为目标版本，并核对 `.workbench/kit-lock.json` 的 `kit_version` 和 `kit_root` 分别指向目标版本和实际发行目录。若自定义了 `FORGE_BIN_DIR` 或 `--bin-dir`，将示例入口换成安装器报告的绝对路径。

## 卸载

使用保存的安装脚本，仅复用原安装目录（`--prefix`、`--bin-dir` 或对应环境变量）与有效的 `CODEX_HOME`。省略 `--local`、`--sha256`、`--version` 和 `--install-codex-skill`；保留全局 skill 时加 `--skip-codex-skill`。以下为默认目录示例。

```sh
bash install.sh --uninstall
```

卸载器仅移除归属可确认且完整的发行资产和入口。全局 skill 须具有完整管理记录且未经修改，其他文件保留。

工作台可能仍引用已卸载版本，继续使用前须重新安装并同步。若装有独立 Observatory LaunchAgent，按[CLI 排障](../99-appendix/cli-and-troubleshooting.md)管理服务。

源码路标：`scripts/install.sh`、`scripts/package-portable.ts`、`src/assets/managed-assets.ts`、`.github/workflows/release.yml`。
