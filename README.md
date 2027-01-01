**English** | [简体中文](README.zh-CN.md)

# forge-kit

[![CI](https://github.com/XuanLee-HEALER/forge-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/XuanLee-HEALER/forge-kit/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/Docs-mdBook-blue)](https://xuanlee-healer.github.io/forge-kit/)
[![Release](https://img.shields.io/github/v/release/XuanLee-HEALER/forge-kit)](https://github.com/XuanLee-HEALER/forge-kit/releases)
![macOS only](https://img.shields.io/badge/platform-macOS%20only-black)
![OpenAI Codex](https://img.shields.io/badge/OpenAI-Codex-black)
![Bun >= 1.4.4](https://img.shields.io/badge/Bun-%3E%3D%201.4.4-fbf0df)
[![MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue)](LICENSE)

**Built specifically for Codex workflow orchestration** on **macOS only (Darwin)**.

Turn a conversation into a traceable engineering delivery. forge-kit is a local workbench that connects specifications, independent reviews, verification, and delivery receipts to the exact Git revisions of your tasks.

## Capabilities

- **Evidence ledger** — Persist tasks, Git attachments, events and delivery receipts across sessions.
- **Specification freeze and amendments** — Establish a confirmed scope and independently derived specifications with traceable revisions.
- **Tiered independent reviews** — Cover business behavior, quality, simplicity and performance, and interface documentation. Record explicit human `wont_fix` dispositions.
- **Isolated verification and test impact analysis (TIA)** — Bind verification to candidate revisions, with affected-test selection and full regression gates.
- **Guard physical fuse** — Check protected Git, ledger and frozen-file operations at the Codex tool boundary.
- **Multi-repository workbenches and parent/child Absorb** — Integrate child tasks and their eligible evidence into a parent task.
- **Observatory** — Follow local task progress and evidence gaps in a read-only, real-time browser view.
- **Native Rex experience** — Use macOS dialogs for questions, notifications and pending-approval panels, navigate tasks, and identify Codex sessions by automatically assigned names. Terminal workflows remain available without Rex. See the [Rex guide](docs/src/03-control-plane/rex.md). Further native integration with Codex and Rex is planned.

```mermaid
flowchart TD
    L0["L0 · Workflow and roles"] --> L1["L1 · Workbench instance"]
    L1 --> L2["L2 · Local engine and CLI"]
    L2 --> Git["Git and target environments"]
    Git --> L2
    L2 --> Ledger["Evidence ledger"]
    Ledger --> UI["Observatory"]
```

## Install

Requires macOS, Git, Bun >= 1.4.4 and Codex.

```sh
curl -fsSL https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh | bash
```

After installation, the optional global Codex skill `$forge-kit` is offered in an interactive terminal.
Use `--install-codex-skill` or `--skip-codex-skill` after `bash -s --` to choose explicitly.

## Three-minute start

1. Add the installed CLI to PATH.
   ```sh
   export PATH="$HOME/.local/bin:$PATH"
   forge --version
   ```
2. Initialize and register an existing Git checkout (replace the example path).
   ```sh
   workspace=/path/to/workspace
   forge init "$workspace"
   forge add-repo "$workspace" --workbench "$workspace"
   ```
3. Start Observatory and open [the local dashboard](http://127.0.0.1:4318/).
   ```sh
   forge ui serve --cwd "$workspace"
   ```

## Learn more

Read the [online Book (Chinese)](https://xuanlee-healer.github.io/forge-kit/) or browse the [Book contents](docs/src/SUMMARY.md). The portable distribution includes the offline Book at `/docs/` in Observatory.

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [License](LICENSE)

## Acknowledgements

Thanks to [OpenAI Codex](https://github.com/openai/codex) and [Rex](https://www.superlogical.com/rex) for the foundations of this workflow.
