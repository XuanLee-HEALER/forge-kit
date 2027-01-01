[English](README.md) | **简体中文**

# forge-kit

[![CI](https://github.com/XuanLee-HEALER/forge-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/XuanLee-HEALER/forge-kit/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/Docs-mdBook-blue)](https://xuanlee-healer.github.io/forge-kit/)
[![Release](https://img.shields.io/github/v/release/XuanLee-HEALER/forge-kit)](https://github.com/XuanLee-HEALER/forge-kit/releases)
![macOS only](https://img.shields.io/badge/platform-macOS%20only-black)
![OpenAI Codex](https://img.shields.io/badge/OpenAI-Codex-black)
![Bun >= 1.4.4](https://img.shields.io/badge/Bun-%3E%3D%201.4.4-fbf0df)
[![MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue)](LICENSE)

**专为 Codex 工作流编排打造**，**仅支持 macOS（Darwin）**。

把一次对话变成可追溯的工程交付。forge-kit 是本地工程工作台，将规格、独立评审、验证与交付回执绑定到任务所涉及的准确 Git 版本。

## 核心能力

- **证据账本** — 跨会话保留任务、Git 挂载、事件与交付回执。
- **规格冻结与增补** — 确认范围，独立派生规格，并保留可追溯的修订。
- **分层独立评审** — 覆盖业务行为、质量、简单性与性能、接口文档，记录操作者明确批准的 `wont_fix`。
- **隔离验证与测试影响分析（TIA）** — 验证绑定候选版本，支持受影响测试选择与全量回归门禁。
- **Guard 物理保险丝** — 在 Codex 工具调用边界检查受保护的 Git、账本和冻结文件操作。
- **多仓工作台与父子 Absorb** — 将子任务及其符合条件的证据集成到父任务。
- **Observatory** — 在本机浏览器只读实时观测任务进度与证据缺口。
- **Rex 原生体验** — 在 macOS 原生界面回答问题、接收通知、通过面板审批和导航任务，并以自动命名识别 Codex 会话。无 Rex 时仍可使用终端工作流。参见 [Rex 指南](docs/src/03-control-plane/rex.md)，后续将进一步深化与 Codex 和 Rex 的原生集成。

```mermaid
flowchart TD
    L0["L0 · 工作流程与角色"] --> L1["L1 · 工作台实例"]
    L1 --> L2["L2 · 本地引擎与 CLI"]
    L2 --> Git["Git 与目标环境"]
    Git --> L2
    L2 --> Ledger["证据账本"]
    Ledger --> UI["Observatory"]
```

## 安装

准备 macOS、Git、Bun >= 1.4.4 和 Codex。

```sh
curl -fsSL https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh | bash
```

安装完成后，交互终端会询问是否安装可选的 Codex 全局技能 `$forge-kit`。
可在 `bash -s --` 后使用 `--install-codex-skill` 或 `--skip-codex-skill` 显式选择。

## 三分钟上手

1. 将已安装的 CLI 加入 PATH。
   ```sh
   export PATH="$HOME/.local/bin:$PATH"
   forge --version
   ```
2. 初始化并登记已有 Git 检出（替换示例路径）。
   ```sh
   workspace=/path/to/workspace
   forge init "$workspace"
   forge add-repo "$workspace" --workbench "$workspace"
   ```
3. 启动 Observatory 并打开[本机观测台](http://127.0.0.1:4318/)。
   ```sh
   forge ui serve --cwd "$workspace"
   ```

## 深入了解

阅读[在线 Book](https://xuanlee-healer.github.io/forge-kit/)，或浏览[全书目录](docs/src/SUMMARY.md)。便携发行包内含离线 Book，可通过 Observatory 的 `/docs/` 阅读。

[版本记录](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) · [许可协议](LICENSE)

## 致谢

感谢 [OpenAI Codex](https://github.com/openai/codex) 与 [Rex](https://www.superlogical.com/rex) 为本工作流提供基础。
