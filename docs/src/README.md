# 序言：从承诺到交付

**开始使用：[安装、升级与卸载](00-start/installation.md) · [三分钟上手](00-start/quick-start.md)**

本书面向使用 Codex 参与工程开发的操作者、开发者和维护者，源码基线为 **v0.13.34**，支持 macOS（Darwin）。ForgeKit 将自由对话中的开发决策变成可以确认、复查和执行的工作流程。

一项复杂变更可能涉及多个仓库、数轮修改和不同测试环境。即使测试昨天全部通过，今天也需要回答它针对哪个版本、覆盖哪些要求，以及分支前进后是否仍可采信。

ForgeKit 在同一个工作台（Workbench）中组织代码仓库、Codex 会话与开发规则。回执（Receipt）是记录动作结果及适用范围、版本的可核查证据。任务账本（Ledger）将规格确认及评审、验证、交付的回执关联到任务和候选版本，操作者可以在本地只读观测台 Observatory 查看进度和实际缺口。

## 从需求到可核实的结果

完整流程始于单一事实来源（SSOT），即操作者确认的需求承诺及验收边界。独立作者据此派生技术方案和测试方案，评审通过后冻结；实现、评审和验证据冻结输入及固定提交进行。交付应满足实例定义的终点及批准条件。

```mermaid
flowchart TD
    A["操作者确认 SSOT"] --> B["独立技术规格"]
    A --> C["独立测试规格"]
    B --> D["独立规格评审与冻结"]
    C --> D
    D --> E["实现与锁定契约用例"]
    E --> F["固定提交：独立评审与隔离验证"]
    F --> G{"当前版本满足门槛？"}
    G -->|否| E
    G -->|是| H["批准的交付终点"]
    A --> L[("任务账本与证据")]
    D --> L
    F --> L
    H --> L
    L --> O["Observatory 只读视图"]
    R["Rex 操作者问答与审批"] --> A
    R --> H
```

## 阅读路线

| 篇章 | 阅读目标 |
| --- | --- |
| [一、理念、基座与设计哲学](01-foundations/workflow-philosophy.md) | 理解人和 AI 的责任、Git 和 Codex 的作用、面向 Agent 的接口设计。 |
| [二、完整开发流程](02-workflow/ledger-and-evidence.md) | 沿一次真实工程改造理解账本、规格、实现协作、评审、验证和交付。 |
| [三、工作台与人类控制面](03-control-plane/workbench-and-config.md) | 配置实例和项目，使用 [Observatory](03-control-plane/observatory.md) 与 [Rex](03-control-plane/rex.md)。 |
| [四、总结与未来展望](04-vision/roadmap-and-closing.md) | 理解当前开发中段的边界及需求端、运维端的发展方向。 |
| [附录 A：CLI 速查与常见排障](99-appendix/cli-and-troubleshooting.md) | 定位命令、状态与故障。 |
| [附录 B：源码架构、模块边界与自举维护](99-appendix/architecture-and-maintenance.md) | 查阅源码依赖、构建与测试入口。 |

文中源码路标相对 ForgeKit 源码根目录。命令中的 `<workbench>` 表示安装后的工作台根，`<repo>` 表示实例内的仓库标识，根仓的标识为 `.`。
