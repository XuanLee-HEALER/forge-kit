---
name: apply
description: 冷启动仓库、接手陌生模块或复核领域卡时，结合离线扫描、近期样本和操作者确认维护个人关注域地图。
---

# 按需维护仓库地图

单仓同址时仓名为 `.`，领域目录为 `root`。多个兄弟仓共用上层工作台；含独立子仓或子模块时，上层只组织项目。领域归属实际子仓，如名为 root 的子仓写 `repo: root`。

仓卡记录目标仓已有规范。未规定的工程细节参考工作台根目录的 `.agents/skills/feature/references/default-engineering-standards.md`。

## 冷启动

1. 在工作台运行 `forge apply --json`，需要时用 `--repo <repo>` 选仓。核对 HEAD、时间窗、浅历史、截断和权限提示。静默仓可加大 `--days`。
2. 用目录骨架、workspaces 和带来源的 entrypoints 核实包边界、命令及工作目录。结合 git_flow、workflows 和禁区草案定位协作与发布约束。
3. 从 convention_files 打开适用的仓库说明和规则。从 style_samples 抽读 3~5 个近期业务源文件，结合仓内 `git log -20 --oneline` 的近期 15~20 条提交交叉核对。样本或历史不足时列出实际依据。
4. 在薄仓卡摘要中回答下面五项。每项尽量附真实样板路径，证据不足写“待核实”。

   - 分层与命名采用什么约定？从一个入口追到业务实现，标出实际模块边界。
   - 数据访问与事务在哪里收口？生成代码和新检出工作树的第一条准备命令是什么？
   - 错误在哪里转换，日志记在哪一层，对外响应信封长什么样？
   - 团队用哪些单元、契约、集成或 e2e 测试？指出最小快检和交付全量命令。
   - 哪些历史旧范式勿照抄？结合仓库说明、旧实现和近期样板给出适用边界，仅有文件年龄时保留待核实。

5. 用三类锚点拟定关注域。沿 entry_signals 找外部入口，沿 persistence_signals 查表、Schema 和下游，用 dir_hotspots 或 cochange_neighbors 核对共同演进的代码。按业务职责命名，缺少的锚点注明待核实。
6. 一次向操作者展示三份可删改的清单。

   | 清单 | 供操作者核对 |
   |---|---|
   | 薄仓卡摘要 | 工程契约、上述五项偏好、分支与 CI 流、禁区和证据路径 |
   | 候选关注域 | 域名、一句话边界、锚定路径、建议先建卡的 1~3 个热区域 |
   | 实例配置草案 | workbench.yaml 的准备与验证动作、各仓环境和执行顺序，ship-policy.yaml 的 forbidden_paths |

   实例配置草案还需列出可选扩展点供操作者勾选：`failure_parser`（存量失败的精准匹配）、`review`（评审角色）、`runtime`（运行时只读查询）、`skill_addenda`（项目流程补充）、`security`（可选交付前防护核对）、`harnesses`（共享验证底座声明）。用 `forge instance contract <kind>` 查看字段和验收方式。

   防护配置草案先读 `forge instance contract security`。已登记的目标仓查 `forge instance show security <repo> --json` 生效值；测绘新发现而尚未登记的仓先查 `forge instance show security default --json` 全局生效值，获准登记后再核对该仓生效值。从仓内已有 HTTP、RPC、鉴权、数据库、文件、CLI、LLM 工具入口归纳职责。按仓实际情况合并 2–4 道白话选择题请操作者确认或微调暴露与权限、资产与不可信输入、多租户/Agent 及排除前提，代拟 mode、exposure、auth_boundary、multi_tenant、agentic、untrusted_inputs、assets、out_of_scope，不要求手写。按既有问答和授权路由，未获授权不写实例；启用但无具体核对目标先对齐。

   可选的 `tech_stack` 按仓列出已有技术栈与组件选型惯例，交由操作者确认。
   用 `forge instance contract tech_stack` 核对规则字段、外部文件形式与规格冻结要求。

   按仓结合项目清单、锁文件、CI、构建脚本和仓库约定，核对干净检出的准备需求。Bun、pnpm、npm、Yarn、Go、Python 和 Rust 项目均用 `purpose: prepare` 声明实际准备命令，纯脚本仓可以留空。在同一份草案中列出 `extensions.actions` 的实际 `argv`、`cwd` 和 `inputs`，以及 `extensions.stages` 的阶段绑定、各仓有效的 `prepare` 与 `stages` 顺序。把锁文件和其他固定输入列入 `inputs`，从项目声明的入口选择阶段。遇缺失输入或误触发时，核对实际脚本、项目清单和变更清单，按授权校准 `when_globs`、`exclude_globs`、`inputs`、`profiles` 与 `forbidden_paths`，并区分默认与 `required_profiles` 门槛；不擅改实例。

   建仓及调优均分别探测单业务文件、单文案或配置小文件、新增一个测试文件的验证选段和测试扇出，可用 `forge verify --plan --json` 核对实际影响。检查单测试文件挂死能否隔离，并按各阶段实测耗时配置 `extensions.stages.<id>.timeout_ms`，结合 `forge doctor --json` 的 verification_hygiene 调整建议。存在 required_evidence 时优先沉淀可复用的共享底座，先查 `forge instance show harnesses <repo> --json`，按 `forge instance contract harnesses` 声明复用范围与生命周期。

   各仓在 `extensions.verification.repos.<repo>` 配置，已登记的根仓用 `"."`。各字段独立继承 `extensions.verification` 的值，仓级 `prepare` 整组覆盖继承列表，`prepare: []` 清空。默认 `worktree` 复用本地依赖，`isolated` 依序运行声明的准备动作，再执行验证。命令可用 `--isolated` 本次升级环境，用 `--offline` 给准备动作传递 `FORGE_VERIFY_OFFLINE=1`，由动作向项目工具传递相应离线选项。

7. 等操作者删改、合并或暂缓。确认后写入薄仓卡和选定的 1~3 张领域卡，仅应用获准的配置项。暂缓时保留预览。

## 局部接手

运行 `forge apply --repo <repo> --focus <path> --json`。从局部文件树出发，沿调用方和共改邻居核对职责、边界及现有卡。
按操作者已有的建卡授权，为长期关注或复杂模块建一张领域卡并登记索引；建卡范围未明确时先展示建议。一次性任务可直接使用扫描结果。

## 变更语义复核

运行 `forge apply check --repo <repo> --path <path> --json`，结合卡片和必要的 diff 判断。

- UNCHANGED 可沿用已提交快照。任务涉及未提交改动时另核对工作树。
- UNMAPPED 按局部接手处理。
- CHANGED 中仅格式、测试或内部调整可沿用并按需推进 SHA。局部字段、入口或约束变化可微调 1~3 行。
- 核心实体、状态机或边界重构，以及 BROKEN 的失效锚点，须核对当前代码后重建。退出关注的卡可标 archived 或删除，并维护索引。

## 卡片契约

薄仓卡使用已有的根仓卡或子仓卡。在 `## Domain Index` 登记域 slug、一句话边界、锚定路径和领域卡相对链接。
领域卡写入 `.workbench/domains/<repo-slug>/<domain>.md`。YAML frontmatter 记录 repo、domain、非空仓内相对路径列表 anchored_paths 和实际核对的完整 last_verified_sha。status 可取 active 或 archived，省略时为 active。
正文写核心实体与状态机、外部入口、持久化与下游、历史债务或补丁区。两类卡各控制在 120 行以内。
保存后运行 `forge doctor` 核对结构和链接。全局查看关注域时运行 `forge apply status --json`。
