# 安装、升级与卸载

ForgeKit 便携包包含 CLI、Observatory 本地服务与界面、离线书及初始化工作台所需的受管资产。安装需要 macOS（Darwin）、可用的 Git 和 Bun 1.4.4 或更高版本；使用工作流还需要 Codex。

## 便携安装

1. 如果 Git 尚未安装，运行 `xcode-select --install`。Bun 的安装方法见 [bun.sh](https://bun.sh/)。
2. 从公开发行仓首页或 Releases 页面确认完整 `owner/repo` 标识，将下例中的 `OWNER` 替换为发行仓所有者。

   ```sh
   release_repo="OWNER/forge-kit"
   curl -fsSL "https://github.com/${release_repo}/releases/latest/download/install.sh" | bash
   export PATH="$HOME/.local/bin:$PATH"
   forge --version
   ```

3. 确认安装器报告入口和安装路径，且版本命令正常输出。可按[三分钟上手](quick-start.md)初始化工作台。

本书对应 v0.13.34 源码基线。正式发布后才能通过发行标签下载 v0.13.34，届时可用以下命令安装指定版本；发布前请使用下文的本地归档安装方式。

```sh
curl -fsSLO "https://github.com/${release_repo}/releases/latest/download/install.sh"
bash install.sh --help
bash install.sh --version v0.13.34 --prefix "$HOME/.local/share/forge-kit" --bin-dir "$HOME/.local/bin"
```

显式参数优先于环境变量。默认安装路径与入口如下。

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--version` | `FORGE_VERSION` | 最新已发布版本 |
| `--prefix` | `FORGE_HOME` | `~/.local/share/forge-kit` |
| `--bin-dir` | `FORGE_BIN_DIR` | `~/.local/bin` |

## 可选的 Codex 全局技能

安装器在便携安装完成后，会询问交互终端用户是否安装全局冷启动技能（Skill，即 Codex 可调用的工作步骤与约定）。回答 `y` 或 `yes` 即安装，其他回答或回车跳过；CI 或无可用终端时默认跳过。

下列选项分别明确选择安装或跳过，不能同时使用。它们用于无需交互的安装流程。

```sh
bash install.sh --install-codex-skill
bash install.sh --skip-codex-skill
```

选择安装技能时，PATH 上必须有可正常运行 `codex --version` 的 Codex。目标为 `${CODEX_HOME:-$HOME/.codex}/skills/forge-kit/SKILL.md`，安装器会报告实际路径。新会话中调用 `$forge-kit` 即可使用冷启动技能。

可选步骤失败时，安装器报告便携 CLI 已安装完成及技能安装错误，并非零退出。解决具体原因后，可用原安装参数加 `--install-codex-skill` 重试。

若历史版本没有全局技能资产，默认跳过全局步骤，显式要求安装时会报错。升级或回退时，已有技能保留到用户选择更新它。

### 独立查询与安装技能

已构建源码版和便携版提供独立命令，无需先初始化工作台。要求 PATH 上有可用的 Codex CLI，或显式设置非空 `CODEX_HOME`。

```sh
forge skill status --json
forge skill install
forge skill install --force --json
```

查询返回 `missing`（未安装）、`current`（当前）、`update_available`（可更新）或 `conflict`（冲突），安装返回 `installed`、`unchanged` 或 `updated`。即使指定 `--force`，安装器也会拒绝覆盖同名用户技能、符号链接、被修改或归属不明的副本。

| JSON 字段 | 含义 |
| --- | --- |
| `status` | 查询分类或安装结果 |
| `path` | 实际目标 `SKILL.md` 路径 |
| `tag` | 当前 CLI 发行标签 |
| `installedTag` | 查询结果为 `current` 或 `update_available` 时已有副本的标签 |
| `reason` | 查询结果为 `conflict` 时的原因 |

查询成功并返回 `conflict` 时退出码为 0，因此自动化应判断 `status` 字段。安装冲突会保留现有内容、向 stderr 报错并非零退出，安装前会重新核验目标身份。查询环境或资产无效时也会非零退出。

发生冲突时，先根据 `reason` 和 `path` 检查目标及祖先目录。若属于路径配置错误，修正配置；若确认是自己的独立技能或已修改副本，先备份完整目录，再移至技能发现根之外。Codex 同时可能发现 `~/.agents/skills/` 中的技能，存在同名项时应核对实际选择。重新查询确认分类后再安装。

## 离线安装与完整性检查

正式发布后，从公开 Releases 页面获取对应安装脚本、归档及同名摘要文件。发布前须从 v0.13.34 源码完成构建与打包（见[自举维护](../99-appendix/architecture-and-maintenance.md)），取得 `dist-release/` 中的这三份配套文件。进入包含这些本地文件的目录后执行命令。

```sh
shasum -a 256 -c forge-kit-v0.13.34-darwin.tar.gz.sha256
bash install.sh --local forge-kit-v0.13.34-darwin.tar.gz
```

如果摘要文件另存，可加 `--sha256 /path/to/checksum`；该安装方式不会访问远端。在线与离线均在解压前校验 SHA-256、归档成员及版本，验证实际解压树和 CLI 输出后再切换入口。同源摘要可以检验内容一致性，独立签名还需要另行建立信任。

## 升级发行包和工作台

安装器将版本保存于 `<prefix>/releases/v<ver>/`，以 `<prefix>/current` 标识当前版本，入口位于 `<bin-dir>/forge`。每个受管版本具有 `.forge-install.json` 归属和文件指纹记录，完整性不满足时会拒绝覆盖；安装和卸载过程对目录加锁以避免并发操作。旧版本目录保留，以便仍引用该版本的工作台继续使用。

1. 重新执行安装命令。如果环境变量 `FORGE_VERSION` 固定旧版本，取消设置或显式指定新版本。
2. 使用新入口同步每个需要更新的工作台。工作台内的 PATH 可能优先使用 `.workbench/bin/forge`，而 `FORGE_KIT_ROOT` 环境覆写会改变 CLI 查找套件的位置。

   ```sh
   workspace=/path/to/workspace
   installed_forge="$HOME/.local/bin/forge"
   env -u FORGE_KIT_ROOT "$installed_forge" --version
   env -u FORGE_KIT_ROOT "$installed_forge" sync "$workspace"
   "$workspace/.workbench/bin/forge" --version
   ```

3. 确认两次版本输出均为目标版本，并检查工作台 `.workbench/kit-lock.json` 内的 `kit_version` 与 `kit_root` 分别指向该版本和实际发行目录。如果使用自定义 `FORGE_BIN_DIR` 或 `--bin-dir`，应将示例入口换成安装器报告的绝对路径。

## 卸载

使用保存的安装脚本和原安装参数或环境变量。若需保留全局技能，增加 `--skip-codex-skill`。

```sh
bash install.sh --uninstall
```

卸载器检查已管理版本及入口的归属，移除可确认且完整的安装资产。全局技能也只移除具有完整管理记录且未经修改的副本；其他文件继续保留。

卸载发行包后，工作台可能仍引用已经移除的版本，因此继续使用前需要重新安装并同步工作台。若安装了独立的 Observatory LaunchAgent，可按[CLI 排障](../99-appendix/cli-and-troubleshooting.md)处理服务生命周期。

源码路标：`scripts/install.sh`、`scripts/package-portable.ts`、`src/assets/managed-assets.ts`、`.github/workflows/release.yml`。
