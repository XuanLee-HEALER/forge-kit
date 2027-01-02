# 序言：从承诺到交付

**开始使用：[安装、升级与卸载](00-start/installation.md) · [三分钟上手](00-start/quick-start.md)**

本书面向使用 Codex 的操作者、开发者和维护者，源码基线为 **v0.13.37**，支持 macOS（Darwin）。ForgeKit 将对话中的开发决策转化为可确认、复查和执行的工程过程。

即使只为订单查询增加状态筛选，也要确定用户默认能看到哪些订单、选中待发货后显示哪些订单，以及清空筛选时如何恢复。复杂变更还会涉及多个仓库、提交和测试环境。每次分支更新后，都需要知道已有评审和测试还能证明哪些承诺。

工作台（Workbench）组织仓库、Codex 会话和开发规则。回执（Receipt）记录动作结果、范围和版本；任务账本（Ledger）将规格确认、评审、验证和交付证据关联到候选版本。操作者通过本地只读观测台 Observatory 查看进度与缺口。

## 从需求到可核实的结果

单一事实来源（SSOT）保存操作者确认的承诺及验收边界。独立作者分别制定技术和测试方案，经评审冻结。实现遵守冻结规格，评审与验证针对固定提交，交付遵守实例终点及批准条件。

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
| [二、完整开发流程](02-workflow/ledger-and-evidence.md) | 沿订单状态筛选需求理解账本、规格、实现协作、评审、验证和交付。 |
| [三、工作台与人类控制面](03-control-plane/workbench-and-config.md) | 配置实例和项目，使用 [Observatory](03-control-plane/observatory.md) 与 [Rex](03-control-plane/rex.md)。 |
| [四、总结与未来展望](04-vision/roadmap-and-closing.md) | 理解当前开发中段的边界及需求端、运维端的发展方向。 |
| [附录 A：CLI 速查与常见排障](99-appendix/cli-and-troubleshooting.md) | 定位命令、状态与故障。 |
| [附录 B：源码架构、模块边界与自举维护](99-appendix/architecture-and-maintenance.md) | 查阅源码依赖、构建与测试入口。 |

源码路标相对 ForgeKit 源码根。`<workbench>` 指工作台根，`<repo>` 指实例仓库标识，根仓为 `.`。
