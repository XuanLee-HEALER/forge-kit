# 目录

[导读：定位、术语与阅读路线](README.md)

# 安装与上手

- [安装、升级与卸载](00-start/installation.md)
- [三分钟上手](00-start/quick-start.md)
- [Rex 原生问答、审批与会话](00-start/rex.md)

# 一、全局架构与设计决策

- [三层架构（L0 / L1 / L2）与职责边界](01-architecture/three-layers.md)
- [源码四域拓扑与分层依赖红线](01-architecture/module-boundaries.md)
- [关键设计取舍（ADR 汇总）](01-architecture/design-decisions.md)

# 二、核心引擎设计（L2）

- [任务账本、Schema 演进与证据模型](02-engine/ledger-and-evidence.md)
- [阶段签收、转向与增量评审](02-engine/phase-checkpoint.md)
- [规格冻结、独立派生与修订机制](02-engine/spec-and-freeze.md)
- [固定版本评审、问题收敛与独立防护核对](02-engine/review-model.md)
- [隔离验证、失败解析与历史夹具](02-engine/verify-and-fixtures.md)
- [交付终点、Runbook 与快轨审批](02-engine/delivery-and-ship.md)
- [父子任务、Absorb 与 Task Memory](02-engine/parent-child-and-memory.md)
- [Guard 物理保险丝与 Hook 被动采集](02-engine/guard-and-hooks.md)
- [黑匣子归档与多角色成本归因](02-engine/audit-and-cost.md)

# 三、工作台与可观测性（L1 & UI）

- [实例配置、Sync 同步与 Skill 定制](03-workbench/instance-and-sync.md)
- [实例配置与扩展契约](03-workbench/instance-configuration.md)
- [按需活地图（Scanner 与卡片探针）](03-workbench/living-map.md)
- [Observatory 只读架构与实时推送](03-workbench/observatory.md)

# 四、自举运维与维护手册

- [本地构建、自举开发与测试编排](04-operations/development-and-testing.md)
- [CLI 命令树与常见排障](04-operations/cli-and-troubleshooting.md)

# 五、工程实战与方法论

- [实战踩坑、演化复盘与架构取舍](05-practice/field-lessons.md)
- [方法论、外部借鉴与背景知识](05-practice/methodology-and-references.md)
